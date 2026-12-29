import { afterEach, describe, expect, it } from 'vitest'
import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import type { OwnerAgentId } from '@morehelm/shared'
import { createDb, nowIso, type Db } from '../src/db.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import { registerProviderRoutes } from '../src/routes/providers.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { cleanupOrgMemberData } from '../src/member-cleanup.js'
import {
  clearPlanUsageCache,
  loadPlanUsage,
  recordPlanUsage,
} from '../src/plan-usage.js'

const SAMPLE_REPORT_A = {
  pools: [
    {
      poolId: 'plan',
      label: 'Plan usage',
      meters: [
        {
          meterId: 'five_hour',
          label: '5-hour limit',
          usedPercent: 42,
          resetsAt: '2030-01-01T05:00:00.000Z',
        },
      ],
    },
  ],
}

const SAMPLE_REPORT_B = {
  pools: [
    {
      poolId: 'plan',
      label: 'Plan usage',
      meters: [
        {
          meterId: 'five_hour',
          label: '5-hour limit',
          usedPercent: 77,
          resetsAt: '2030-01-01T06:00:00.000Z',
        },
      ],
    },
  ],
}

async function seedContext(probePlanUsage?: (input: {
  orgId: string
  userId: string
  device: { id: string }
  harness: OwnerAgentId
}) => Promise<unknown | null>) {
  process.env[ALLOW_REGISTRATION_ENV] = 'true'
  resetRateLimits()
  const db = await createDb(':memory:')
  const app = Fastify({ forceCloseConnections: true })
  await app.register(cookie)
  registerAuthRoutes(app, db)
  registerDeviceRoutes(app, db)
  registerProviderRoutes(app, db, probePlanUsage ? { probePlanUsage } : {})
  await app.ready()

  const regOwner = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: {
      email: 'alice@example.com',
      name: 'Alice',
      password: 'Password123!',
      orgName: 'Acme Lab',
    },
  })
  expect(regOwner.statusCode).toBe(200)
  const ownerCookie = regOwner.cookies[0]!.name + '=' + regOwner.cookies[0]!.value
  const ownerData = regOwner.json() as { user: { id: string }; org: { id: string } }

  const regOther = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: {
      email: 'bob@example.com',
      name: 'Bob',
      password: 'Password123!',
      orgName: 'Other Org',
    },
  })
  expect(regOther.statusCode).toBe(200)
  const otherCookie = regOther.cookies[0]!.name + '=' + regOther.cookies[0]!.value
  const otherData = regOther.json() as { user: { id: string }; org: { id: string } }

  // Seed a paired open-terminal device owned by Alice.
  const deviceId = 'dev-plan-1'
  const now = nowIso()
  await db.run(
    `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json, created_at)
     VALUES ($1, $2, $3, 'Workstation', 'open-terminal', 'online', '{}', $4, $5)`,
    [
      deviceId,
      ownerData.org.id,
      ownerData.user.id,
      JSON.stringify({ baseUrl: 'http://100.64.0.1:8123' }),
      now,
    ],
  )

  return {
    db,
    app,
    owner: { id: ownerData.user.id, orgId: ownerData.org.id, cookie: ownerCookie },
    other: { id: otherData.user.id, orgId: otherData.org.id, cookie: otherCookie },
    deviceId,
  }
}

afterEach(() => {
  clearPlanUsageCache()
})

describe('persisted plan usage across restarts', () => {
  it('persists snapshots in the database and survives in-memory cache clears (restarts)', async () => {
    const ctx = await seedContext()
    try {
      const saved = await recordPlanUsage(ctx.db, {
        orgId: ctx.owner.orgId,
        userId: ctx.owner.id,
        deviceId: ctx.deviceId,
        harness: 'claude',
        report: SAMPLE_REPORT_A,
        source: 'stream',
        at: '2030-01-01T01:00:00.000Z',
      })
      expect(saved).toMatchObject({
        at: '2030-01-01T01:00:00.000Z',
        source: 'stream',
        meters: [
          {
            label: '5-hour limit',
            usedPercent: 42,
            resetsAt: '2030-01-01T05:00:00.000Z',
          },
        ],
      })

      // Simulate hub restart by wiping in-memory state.
      clearPlanUsageCache()

      const reloaded = await loadPlanUsage(
        ctx.db,
        ctx.owner.orgId,
        ctx.owner.id,
        ctx.deviceId,
        'claude',
      )
      expect(reloaded).toEqual(saved)

      const res = await ctx.app.inject({
        method: 'GET',
        url: `/api/devices/${ctx.deviceId}/plan-usage?harness=claude`,
        headers: { cookie: ctx.owner.cookie },
      })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual({ usage: saved })
    } finally {
      await ctx.app.close()
      await ctx.db.close()
    }
  })

  it('preserves probedAt across newer streamed ticks and refuses to clobber newer streams with stale probes', async () => {
    const db: Db = await createDb(':memory:')
    try {
      // 1. Probe at 01:00 succeeds with 42%.
      const probed = await recordPlanUsage(db, {
        orgId: 'org-1',
        userId: 'user-1',
        deviceId: 'dev-1',
        harness: 'codex',
        report: SAMPLE_REPORT_A,
        source: 'probe',
        at: '2030-01-01T01:00:00.000Z',
        probedAt: '2030-01-01T01:00:00.000Z',
      })
      expect(probed?.probedAt).toBe('2030-01-01T01:00:00.000Z')
      expect(probed?.source).toBe('probe')

      // 2. Newer streamed tick at 01:05 arrives with 77%: must update meters/at/source AND preserve probedAt.
      const streamed = await recordPlanUsage(db, {
        orgId: 'org-1',
        userId: 'user-1',
        deviceId: 'dev-1',
        harness: 'codex',
        report: SAMPLE_REPORT_B,
        source: 'stream',
        at: '2030-01-01T01:05:00.000Z',
      })
      expect(streamed?.meters[0]?.usedPercent).toBe(77)
      expect(streamed?.at).toBe('2030-01-01T01:05:00.000Z')
      expect(streamed?.probedAt).toBe('2030-01-01T01:00:00.000Z')
      expect(streamed?.source).toBe('stream')

      // 3. Stale probe dated 01:02 arrives late: must NOT overwrite the 01:05 meters, only advance probedAt.
      const afterStaleProbe = await recordPlanUsage(db, {
        orgId: 'org-1',
        userId: 'user-1',
        deviceId: 'dev-1',
        harness: 'codex',
        report: SAMPLE_REPORT_A,
        source: 'probe',
        at: '2030-01-01T01:02:00.000Z',
        probedAt: '2030-01-01T01:06:00.000Z',
      })
      expect(afterStaleProbe?.meters[0]?.usedPercent).toBe(77)
      expect(afterStaleProbe?.at).toBe('2030-01-01T01:05:00.000Z')
      expect(afterStaleProbe?.probedAt).toBe('2030-01-01T01:06:00.000Z')

      // 4. Empty probe at 01:07 must NOT wipe existing meters, only advance probedAt.
      const afterEmptyProbe = await recordPlanUsage(db, {
        orgId: 'org-1',
        userId: 'user-1',
        deviceId: 'dev-1',
        harness: 'codex',
        report: null,
        source: 'probe',
        probedAt: '2030-01-01T01:07:00.000Z',
      })
      expect(afterEmptyProbe?.meters[0]?.usedPercent).toBe(77)
      expect(afterEmptyProbe?.probedAt).toBe('2030-01-01T01:07:00.000Z')

      // Verify persisted cleanly across cache clear.
      clearPlanUsageCache()
      const persisted = await loadPlanUsage(db, 'org-1', 'user-1', 'dev-1', 'codex')
      expect(persisted).toEqual(afterEmptyProbe)
    } finally {
      await db.close()
    }
  })

  it('exposes POST /api/devices/:deviceId/plan-usage/refresh strictly to the device owner', async () => {
    let probeCalls = 0
    const ctx = await seedContext(async () => {
      probeCalls += 1
      return SAMPLE_REPORT_B
    })
    try {
      // Another org cannot refresh or read.
      const foreign = await ctx.app.inject({
        method: 'POST',
        url: `/api/devices/${ctx.deviceId}/plan-usage/refresh`,
        headers: { cookie: ctx.other.cookie },
        payload: { harness: 'claude' },
      })
      expect(foreign.statusCode).toBe(404)
      expect(probeCalls).toBe(0)

      // Same-org non-owner (even admin) cannot refresh.
      await ctx.db.run(
        'INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)',
        [ctx.owner.orgId, ctx.other.id, 'admin'],
      )
      const invalidHarness = await ctx.app.inject({
        method: 'POST',
        url: `/api/devices/${ctx.deviceId}/plan-usage/refresh`,
        headers: { cookie: ctx.owner.cookie },
        payload: { harness: 'opencode' },
      })
      expect(invalidHarness.statusCode).toBe(400)

      // Owner refresh succeeds and persists.
      const refreshed = await ctx.app.inject({
        method: 'POST',
        url: `/api/devices/${ctx.deviceId}/plan-usage/refresh`,
        headers: { cookie: ctx.owner.cookie },
        payload: { harness: 'claude' },
      })
      expect(refreshed.statusCode).toBe(200)
      const body = refreshed.json() as {
        usage: { meters: Array<{ usedPercent: number }>; probedAt?: string; source?: string } | null
        refreshed: boolean
        probedAt: string
      }
      expect(body.refreshed).toBe(true)
      expect(body.usage?.meters[0]?.usedPercent).toBe(77)
      expect(body.usage?.probedAt).toBe(body.probedAt)
      expect(body.usage?.source).toBe('probe')
      expect(probeCalls).toBe(1)

      // Survives restart.
      clearPlanUsageCache()
      const afterRestart = await ctx.app.inject({
        method: 'GET',
        url: `/api/devices/${ctx.deviceId}/plan-usage?harness=claude`,
        headers: { cookie: ctx.owner.cookie },
      })
      expect(afterRestart.statusCode).toBe(200)
      expect(afterRestart.json().usage.meters[0].usedPercent).toBe(77)
    } finally {
      await ctx.app.close()
      await ctx.db.close()
    }
  })

  it('cleans up persisted plan usage snapshots for the departed org on member offboarding', async () => {
    const ctx = await seedContext()
    try {
      await recordPlanUsage(ctx.db, {
        orgId: ctx.owner.orgId,
        userId: ctx.owner.id,
        deviceId: ctx.deviceId,
        harness: 'claude',
        report: SAMPLE_REPORT_A,
      })
      await recordPlanUsage(ctx.db, {
        orgId: ctx.other.orgId,
        userId: ctx.owner.id,
        deviceId: 'dev-other-org',
        harness: 'claude',
        report: SAMPLE_REPORT_B,
      })

      await cleanupOrgMemberData(ctx.db, ctx.owner.orgId, ctx.owner.id)
      clearPlanUsageCache()

      expect(
        await loadPlanUsage(ctx.db, ctx.owner.orgId, ctx.owner.id, ctx.deviceId, 'claude'),
      ).toBeNull()
      // Multi-org safety: other org snapshot stays intact.
      expect(
        (await loadPlanUsage(ctx.db, ctx.other.orgId, ctx.owner.id, 'dev-other-org', 'claude'))
          ?.meters[0]?.usedPercent,
      ).toBe(77)
    } finally {
      await ctx.app.close()
      await ctx.db.close()
    }
  })
})
