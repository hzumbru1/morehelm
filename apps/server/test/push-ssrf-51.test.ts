/**
 * Web Push endpoint SSRF tests (#51).
 *
 * The endpoint is member-supplied and the hub POSTs to it, so the
 * properties here state the contract directly: no spelling of a
 * loopback/LAN/link-local/metadata address, no plain HTTP, and no
 * nonstandard port is ever accepted, whatever DNS says. The
 * integration cases then cover the two moments that matter —
 * subscribing, and sending to a hostname that rebinds after it was
 * stored.
 */
import { createECDH, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import * as fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { generateVAPIDKeys } from 'web-push'
import type { Db } from '../src/db.js'
import {
  MAX_PUSH_SUBSCRIPTIONS_PER_USER,
  __resetVapidCacheForTests,
  createNotification,
  createPushSender,
  parsePushSubscription,
  savePushSubscription,
  updateNotificationPreferences,
  validatePushEndpoint,
} from '../src/notifications.js'
import { createTestDb } from './helpers/db.js'

const octet = fc.integer({ min: 0, max: 255 })
/** IPv4 addresses that must never be reachable: loopback, LAN, CGNAT, link-local/IMDS, reserved. */
const blockedIpv4 = fc.oneof(
  fc.tuple(octet, octet, octet).map(([b, c, d]) => `127.${b}.${c}.${d}`),
  fc.tuple(octet, octet, octet).map(([b, c, d]) => `10.${b}.${c}.${d}`),
  fc.tuple(octet, octet).map(([c, d]) => `192.168.${c}.${d}`),
  fc.tuple(fc.integer({ min: 16, max: 31 }), octet, octet).map(([b, c, d]) => `172.${b}.${c}.${d}`),
  fc.tuple(octet, octet).map(([c, d]) => `169.254.${c}.${d}`),
  fc.tuple(fc.integer({ min: 64, max: 127 }), octet, octet).map(([b, c, d]) => `100.${b}.${c}.${d}`),
  fc.tuple(octet, octet, octet).map(([b, c, d]) => `0.${b}.${c}.${d}`),
  fc.tuple(fc.integer({ min: 224, max: 255 }), octet, octet, octet).map(([a, b, c, d]) => `${a}.${b}.${c}.${d}`),
)
const path = fc
  .array(fc.stringMatching(/^[A-Za-z0-9_-]{1,12}$/), { maxLength: 3 })
  .map((parts) => `/${parts.join('/')}`)

describe('push endpoint SSRF properties (#51)', () => {
  it('never accepts a blocked IPv4 literal, in any path/query clothing', async () => {
    await fc.assert(
      fc.asyncProperty(blockedIpv4, path, fc.boolean(), async (ip, p, query) => {
        await expect(
          validatePushEndpoint(`https://${ip}${p}${query ? '?x=1' : ''}`),
        ).rejects.toThrow()
      }),
      { numRuns: 200 },
    )
  })

  it('never accepts a hostname whose DNS answers include a blocked address', async () => {
    await fc.assert(
      fc.asyncProperty(blockedIpv4, fc.boolean(), async (ip, mixed) => {
        // `mixed` puts a public answer first: checking only the first
        // record is the classic way this check fails.
        const lookup = async () =>
          mixed
            ? [
                { address: '93.184.216.34', family: 4 as const },
                { address: ip, family: 4 as const },
              ]
            : [{ address: ip, family: 4 as const }]
        await expect(
          validatePushEndpoint('https://push.attacker.example/sub', { lookup }),
        ).rejects.toThrow()
      }),
      { numRuns: 200 },
    )
  })

  it('never accepts plain HTTP or a nonstandard port, even for public hosts', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 65535 }).filter((port) => port !== 443),
        async (port) => {
          const lookup = async () => [{ address: '93.184.216.34', family: 4 as const }]
          await expect(
            validatePushEndpoint(`https://push.example:${port}/sub`, { lookup }),
          ).rejects.toThrow(/standard HTTPS port/)
          await expect(validatePushEndpoint('http://push.example/sub', { lookup })).rejects.toThrow()
        },
      ),
      { numRuns: 100 },
    )
  })

  it('rejects loopback/metadata spellings the URL parser normalizes', async () => {
    for (const endpoint of [
      'https://localhost/sub',
      'https://foo.localhost/sub',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://2130706433/sub', // 127.0.0.1 as one integer
      'https://0x7f000001/sub',
      'https://[::1]/sub',
      'https://[::ffff:127.0.0.1]/sub',
      'https://[fd00:ec2::254]/sub',
      'https://[fe80::1]/sub',
      'https://user:pass@93.184.216.34/sub',
    ]) {
      await expect(validatePushEndpoint(endpoint), endpoint).rejects.toThrow()
    }
  })

  it('accepts a real-shaped push endpoint and records the validated address for pinning', async () => {
    const validated = await validatePushEndpoint('https://fcm.googleapis.com/fcm/send/abc', {
      lookup: async () => [{ address: '142.250.80.10', family: 4 as const }],
    })
    expect(validated.addresses).toEqual([{ address: '142.250.80.10', family: 4 }])
    // The sender hands exactly this validation to ssrfSafeFetch, whose
    // lookup ignores the hostname entirely — proven against a real
    // socket in the bounded-sender suite below, where the hostname
    // doesn't resolve at all and the request still lands on the
    // validated address.
  })

  it('parsePushSubscription refuses http and odd ports before DNS is even asked', () => {
    const keys = { p256dh: 'k', auth: 'a' }
    expect(parsePushSubscription({ endpoint: 'http://93.184.216.34/x', keys })).toBeNull()
    expect(parsePushSubscription({ endpoint: 'https://93.184.216.34:8443/x', keys })).toBeNull()
    expect(parsePushSubscription({ endpoint: 'https://93.184.216.34/x', keys })).not.toBeNull()
  })
})

describe('push subscription storage and sending (#51)', () => {
  let db: Db
  beforeEach(async () => {
    db = await createTestDb()
    const keys = generateVAPIDKeys()
    process.env.VAPID_PUBLIC_KEY = keys.publicKey
    process.env.VAPID_PRIVATE_KEY = keys.privateKey
    __resetVapidCacheForTests()
    await updateNotificationPreferences(db, 'user-1', { pushEnabled: true })
  })
  afterEach(async () => {
    delete process.env.VAPID_PUBLIC_KEY
    delete process.env.VAPID_PRIVATE_KEY
    __resetVapidCacheForTests()
    await db.close()
  })

  it('refuses to store a LAN endpoint', async () => {
    await expect(
      savePushSubscription(db, 'user-1', {
        endpoint: 'https://192.168.1.1/admin',
        keys: { p256dh: 'k', auth: 'a' },
      }),
    ).rejects.toThrow()
    expect(await db.all('SELECT id FROM push_subscriptions')).toEqual([])
  })

  it('does not send to a hostname that rebinds into the LAN after subscribing', async () => {
    // Public at subscribe time…
    await savePushSubscription(
      db,
      'user-1',
      { endpoint: 'https://push.attacker.example/sub', keys: { p256dh: 'k', auth: 'a' } },
      { lookup: async () => [{ address: '93.184.216.34', family: 4 as const }] },
    )
    let sent = 0
    await createNotification(
      db,
      { userId: 'user-1', orgId: 'org-1', type: 'run_finished', title: 't', body: 'b' },
      {
        sender: async () => {
          sent += 1
        },
        // …loopback by send time. No request, and the subscription
        // survives (a DNS outage must not prune real browsers).
        pushLookup: async () => [{ address: '127.0.0.1', family: 4 as const }],
      },
    )
    expect(sent).toBe(0)
    expect(await db.all('SELECT id FROM push_subscriptions')).toHaveLength(1)
  })

  it('does not send to a pre-#51 row that never passed validation, or when DNS fails', async () => {
    const now = new Date().toISOString()
    await db.run(
      `INSERT INTO push_subscriptions (id, user_id, endpoint, subscription_json, created_at, updated_at)
       VALUES ('s1', 'user-1', $1, $2, $3, $3)`,
      [
        'http://169.254.169.254/latest/meta-data/',
        JSON.stringify({
          endpoint: 'http://169.254.169.254/latest/meta-data/',
          keys: { p256dh: 'k', auth: 'a' },
        }),
        now,
      ],
    )
    await savePushSubscription(
      db,
      'user-1',
      { endpoint: 'https://push.example/sub', keys: { p256dh: 'k', auth: 'a' } },
      { lookup: async () => { throw new Error('ENOTFOUND') } },
    )
    let sent = 0
    await createNotification(
      db,
      { userId: 'user-1', orgId: 'org-1', type: 'run_finished', title: 't', body: 'b' },
      {
        sender: async () => {
          sent += 1
        },
        pushLookup: async () => {
          throw new Error('EAI_AGAIN')
        },
      },
    )
    expect(sent).toBe(0)
  })

  it('hands the sender the validated addresses for pinning', async () => {
    await savePushSubscription(
      db,
      'user-1',
      { endpoint: 'https://push.example/sub', keys: { p256dh: 'k', auth: 'a' } },
      { lookup: async () => [{ address: '93.184.216.34', family: 4 as const }] },
    )
    const seen: unknown[] = []
    await createNotification(
      db,
      { userId: 'user-1', orgId: 'org-1', type: 'run_finished', title: 't', body: 'b' },
      {
        sender: async (_c, _s, _p, validated) => {
          seen.push(validated?.addresses)
        },
        pushLookup: async () => [{ address: '93.184.216.34', family: 4 as const }],
      },
    )
    expect(seen).toEqual([[{ address: '93.184.216.34', family: 4 }]])
  })
})

describe('bounded push sender and subscription cap', () => {
  let server: Server | null = null
  let mode: 'ok' | 'endless' | 'stall' | 'huge-gone' = 'ok'
  let received = 0
  const timers: ReturnType<typeof setInterval>[] = []

  afterEach(async () => {
    timers.forEach(clearInterval)
    timers.length = 0
    if (server) {
      server.closeAllConnections?.()
      await new Promise<void>((r) => server!.close(() => r()))
      server = null
    }
  })

  /** A push service on 127.0.0.1, reached through a hostname that doesn't resolve. */
  async function startPushService() {
    server = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        received += 1
        if (mode === 'ok') {
          res.writeHead(201, { 'content-type': 'text/plain' })
          res.end('created')
        } else if (mode === 'stall') {
          // Headers, a first byte, then silence. Socket inactivity
          // would eventually fire; a trickle never would, which is
          // why the deadline has to be total.
          res.writeHead(201, { 'content-type': 'text/plain' })
          res.write('x')
          timers.push(setInterval(() => res.write('x'), 40))
        } else {
          // An endless body (or an oversized 410 error page): the
          // sender must destroy the request at the cap, not buffer it.
          res.writeHead(mode === 'huge-gone' ? 410 : 201, { 'content-type': 'text/plain' })
          timers.push(setInterval(() => res.write('y'.repeat(8192)), 5))
        }
      })
    })
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
    const { port } = server.address() as AddressInfo
    const endpoint = `http://push.invalid:${port}/sub`
    const ecdh = createECDH('prime256v1')
    ecdh.generateKeys()
    return {
      subscription: {
        endpoint,
        keys: {
          p256dh: ecdh.getPublicKey().toString('base64url'),
          auth: randomBytes(16).toString('base64url'),
        },
      },
      // Hand-built the way validatePushEndpoint would return it, but
      // pointing at the local service: pinning means the request
      // lands here even though push.invalid resolves nowhere.
      validated: {
        url: new URL(endpoint),
        normalizedUrl: endpoint,
        host: 'push.invalid',
        addresses: [{ address: '127.0.0.1', family: 4 as const }],
      },
      config: { ...generateVAPIDKeys(), subject: 'mailto:hub@example.com' },
    }
  }

  it('delivers the encrypted request to the pinned address', async () => {
    mode = 'ok'
    received = 0
    const { subscription, validated, config } = await startPushService()
    await expect(
      createPushSender()(config, subscription, '{"title":"t"}', validated),
    ).resolves.toBeUndefined()
    expect(received).toBe(1)
  })

  it('destroys an endless response at the body cap instead of buffering it', async () => {
    mode = 'endless'
    const { subscription, validated, config } = await startPushService()
    const started = Date.now()
    await expect(
      createPushSender({ timeoutMs: 5_000, maxResponseBytes: 16 * 1024 })(
        config,
        subscription,
        '{"title":"t"}',
        validated,
      ),
    ).rejects.toThrow(/response body exceeded/)
    // The cap ended it, not the deadline.
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('keeps the status on an oversized error page, so a gone subscription still prunes', async () => {
    mode = 'huge-gone'
    const { subscription, validated, config } = await startPushService()
    await expect(
      createPushSender()(config, subscription, '{"title":"t"}', validated),
    ).rejects.toMatchObject({ statusCode: 410 })
  })

  it('ends a trickling response at the total deadline', async () => {
    mode = 'stall'
    const { subscription, validated, config } = await startPushService()
    const started = Date.now()
    await expect(
      createPushSender({ timeoutMs: 250 })(config, subscription, '{"title":"t"}', validated),
    ).rejects.toThrow(/timed out/)
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('caps subscriptions per user, while a refresh of a held endpoint always works', async () => {
    const db = await createTestDb()
    try {
      const lookup = async () => [{ address: '93.184.216.34', family: 4 as const }]
      for (let i = 0; i < MAX_PUSH_SUBSCRIPTIONS_PER_USER; i += 1) {
        await savePushSubscription(
          db,
          'user-1',
          { endpoint: `https://push.example/sub-${i}`, keys: { p256dh: 'k', auth: 'a' } },
          { lookup },
        )
      }
      await expect(
        savePushSubscription(
          db,
          'user-1',
          { endpoint: 'https://push.example/one-too-many', keys: { p256dh: 'k', auth: 'a' } },
          { lookup },
        ),
      ).rejects.toThrow(/push subscriptions/)
      // Refreshing one they already hold, and another user's list,
      // are both unaffected by the cap.
      await savePushSubscription(
        db,
        'user-1',
        { endpoint: 'https://push.example/sub-0', keys: { p256dh: 'k2', auth: 'a2' } },
        { lookup },
      )
      await savePushSubscription(
        db,
        'user-2',
        { endpoint: 'https://push.example/theirs', keys: { p256dh: 'k', auth: 'a' } },
        { lookup },
      )
      expect(await db.all('SELECT id FROM push_subscriptions WHERE user_id = $1', ['user-1']))
        .toHaveLength(MAX_PUSH_SUBSCRIPTIONS_PER_USER)
    } finally {
      await db.close()
    }
  })
})
