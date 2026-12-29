/**
 * Tailscale HTTPS `serve` diagnostics tests (Wave 5A).
 *
 * Covers:
 *   - Cross-platform Tailscale CLI binary discovery (macOS app bundle, Linux, Windows)
 *   - `tailscale status --json` parsing & secret-safe enum classification:
 *       not_installed | not_running | not_logged_in | https_disabled | ready
 *   - Strict redaction: raw stderr containing `tskey-` / auth keys is NEVER echoed
 *   - Actionable `tailscale serve --bg --https=443 http://127.0.0.1:<port>` guidance
 *   - Instance-admin-only integration in GET /api/org/diagnostics (never leaked to workspace scope)
 *   - CLI integration in scripts/doctor.mjs
 */
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { OrgDiagnosticsReport } from '@morehelm/shared'
import { buildApp } from '../src/app.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import {
  probeTailscaleHttps,
  resolveTailscaleBinaryCandidates,
  type TailscaleCommandRunner,
} from '../src/tailscale-diagnostics.js'
import { createTestDb } from './helpers/db.js'

describe('Tailscale binary resolution & status classification', () => {
  it('resolves platform-appropriate Tailscale CLI candidates', () => {
    const mac = resolveTailscaleBinaryCandidates('darwin', {})
    expect(mac).toContain('/Applications/Tailscale.app/Contents/MacOS/Tailscale')
    expect(mac).toContain('tailscale')

    const linux = resolveTailscaleBinaryCandidates('linux', {})
    expect(linux).toContain('/usr/bin/tailscale')
    expect(linux).toContain('tailscale')

    const win = resolveTailscaleBinaryCandidates('win32', {
      ProgramFiles: 'C:\\Program Files',
      LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local',
    })
    expect(win).toContain('C:\\Program Files\\Tailscale\\tailscale.exe')
    expect(win).toContain('C:\\Users\\demo\\AppData\\Local\\Tailscale\\tailscale.exe')
    expect(win).toContain('tailscale.exe')
  })

  it('classifies not_installed when no binary is found', async () => {
    const runner: TailscaleCommandRunner = async () => ({
      code: 127,
      stdout: '',
      stderr: 'ENOENT',
    })
    const diag = await probeTailscaleHttps({
      platform: 'linux',
      env: { PORT: '8787' },
      existsFn: () => false,
      runner,
    })
    expect(diag.status).toBe('not_installed')
    expect(diag.serveCommand).toBe('tailscale serve --bg --https=443 http://127.0.0.1:8787')
    expect(diag.dnsName).toBeNull()
    expect(diag.tailscaleIps).toEqual([])
  })

  it('classifies not_running, not_logged_in, https_disabled, and ready from status --json', async () => {
    const makeRunner = (payload: unknown): TailscaleCommandRunner => async () => ({
      code: 0,
      stdout: JSON.stringify(payload),
      stderr: '',
    })

    const stopped = await probeTailscaleHttps({
      platform: 'darwin',
      env: { PORT: '9000' },
      existsFn: (p) => p === '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      runner: makeRunner({ BackendState: 'Stopped', Self: { DNSName: '', TailscaleIPs: [] } }),
    })
    expect(stopped.status).toBe('not_running')
    expect(stopped.serveCommand).toBe('tailscale serve --bg --https=443 http://127.0.0.1:9000')

    const needsLogin = await probeTailscaleHttps({
      platform: 'linux',
      env: {},
      existsFn: () => false,
      runner: makeRunner({ BackendState: 'NeedsLogin', Self: {} }),
    })
    expect(needsLogin.status).toBe('not_logged_in')

    const httpsOff = await probeTailscaleHttps({
      platform: 'linux',
      env: {},
      existsFn: () => false,
      runner: makeRunner({
        BackendState: 'Running',
        Self: {
          DNSName: 'hub.tailnet.ts.net.',
          TailscaleIPs: ['100.64.0.1'],
          CapMap: {},
        },
        CertDomains: [],
      }),
    })
    expect(httpsOff.status).toBe('https_disabled')
    expect(httpsOff.dnsName).toBe('hub.tailnet.ts.net')
    expect(httpsOff.tailscaleIps).toEqual(['100.64.0.1'])
    expect(httpsOff.remediation.toLowerCase()).toContain('https')

    const ready = await probeTailscaleHttps({
      platform: 'linux',
      env: { PORT: '8787' },
      existsFn: () => false,
      runner: makeRunner({
        BackendState: 'Running',
        Self: {
          DNSName: 'hub.tailnet.ts.net.',
          TailscaleIPs: ['100.64.0.1', 'fd7a:115c:a1e0::1'],
          CapMap: { https: [] },
        },
      }),
    })
    expect(ready.status).toBe('ready')
    expect(ready.dnsName).toBe('hub.tailnet.ts.net')
    expect(ready.httpsOrigin).toBe('https://hub.tailnet.ts.net')
    expect(ready.serveCommand).toBe('tailscale serve --bg --https=443 http://127.0.0.1:8787')
    expect(ready.remediation).toContain('tailscale serve --bg --https=443 http://127.0.0.1:8787')
  })

  it('never leaks raw stderr or tskey- tokens in any diagnostic field', async () => {
    const fakeAuthKey = ['tskey', 'auth', 'kFakeSecret999', 'abcdef123456'].join('-')
    const secretStderr =
      `failed to authenticate with ${fakeAuthKey}: daemon logged out; run tailscale login`
    const runner: TailscaleCommandRunner = async () => ({
      code: 1,
      stdout: '',
      stderr: secretStderr,
    })

    const diag = await probeTailscaleHttps({
      platform: 'linux',
      env: {},
      existsFn: () => false,
      runner,
    })
    expect(diag.status).toBe('not_logged_in')
    const serialized = JSON.stringify(diag)
    expect(serialized).not.toContain('tskey-')
    expect(serialized).not.toContain('kFakeSecret999')
    expect(serialized).not.toContain('abcdef123456')

    const fakeEphemeralKey = ['tskey', 'ephemeral', 'LEAKME'].join('-')
    const daemonDown = await probeTailscaleHttps({
      platform: 'linux',
      env: {},
      existsFn: () => false,
      runner: async () => ({
        code: 1,
        stdout: '',
        stderr: `failed to connect to local tailscaled (${fakeEphemeralKey})`,
      }),
    })
    expect(daemonDown.status).toBe('not_running')
    expect(JSON.stringify(daemonDown)).not.toContain('tskey-')
    expect(JSON.stringify(daemonDown)).not.toContain('LEAKME')
  })
})

describe('Tailscale HTTPS diagnostics in /api/org/diagnostics and scripts/doctor.mjs', () => {
  let prevKey: string | undefined
  let prevAllowReg: string | undefined

  beforeEach(() => {
    prevKey = process.env[INSTANCE_SECRET_KEY_ENV]
    prevAllowReg = process.env[ALLOW_REGISTRATION_ENV]
    process.env[INSTANCE_SECRET_KEY_ENV] = '77'.repeat(32)
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
  })

  afterEach(() => {
    if (prevKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
    else process.env[INSTANCE_SECRET_KEY_ENV] = prevKey
    if (prevAllowReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
    else process.env[ALLOW_REGISTRATION_ENV] = prevAllowReg
  })

  it('exposes tailscale_https check ONLY to instance admins and omits it from workspace scope', async () => {
    const tailscaleRunner: TailscaleCommandRunner = async () => ({
      code: 0,
      stdout: JSON.stringify({
        BackendState: 'Running',
        Self: {
          DNSName: 'morehelm.example.ts.net.',
          TailscaleIPs: ['100.64.0.1'],
          CapMap: { https: [] },
        },
      }),
      stderr: '',
    })

    const db = await createTestDb()
    const app = buildApp(db, {
      scheduledTasksScheduler: false,
      offlineQueueScheduler: false,
      tailscaleRunner,
    })
    await app.ready()

    try {
      const firstReg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'admin-ts@example.com', name: 'Admin', password: 'password123456' },
      })
      const adminCookie = firstReg.cookies.map((c) => `${c.name}=${c.value}`).join('; ')

      const secondReg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'ws-owner-ts@example.com', name: 'WsOwner', password: 'password123456' },
      })
      const wsCookie = secondReg.cookies.map((c) => `${c.name}=${c.value}`).join('; ')

      const adminRes = await app.inject({
        method: 'GET',
        url: '/api/org/diagnostics',
        headers: { cookie: adminCookie },
      })
      expect(adminRes.statusCode).toBe(200)
      const adminBody = adminRes.json() as OrgDiagnosticsReport
      const tsCheck = adminBody.checks.find((c) => c.id === 'tailscale_https')
      expect(tsCheck).toBeDefined()
      expect(tsCheck?.severity).toBe('ok')
      expect(tsCheck?.detail).toContain('morehelm.example.ts.net')
      expect(tsCheck?.remediation).toContain('tailscale serve --bg --https=443')

      const wsRes = await app.inject({
        method: 'GET',
        url: '/api/org/diagnostics',
        headers: { cookie: wsCookie },
      })
      expect(wsRes.statusCode).toBe(200)
      const wsBody = wsRes.json() as OrgDiagnosticsReport
      expect(wsBody.scope).toBe('workspace')
      expect(wsBody.checks.find((c) => c.id === 'tailscale_https')).toBeUndefined()
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('includes secret-safe tailscale_https check in scripts/doctor.mjs without failing exit code when not installed', async () => {
    const doctorPath = resolve(fileURLToPath(new URL('../../../scripts/doctor.mjs', import.meta.url)))
    const doctorMod = (await import(pathToFileURL(doctorPath).href)) as {
      runDoctor: (
        argv: string[],
        baseEnv: Record<string, string | undefined>,
        deps?: { tailscaleRunner?: TailscaleCommandRunner },
      ) => Promise<{
        ok: boolean
        checks: Array<{ id: string; status: string; message: string; hint?: string }>
      }>
    }
    const baseEnv = {
      INSTANCE_SECRET_KEY: '77'.repeat(32),
      DATABASE_URL: 'pglite:///tmp/demo-db',
      PUBLIC_URL: 'http://127.0.0.1:8787',
      PORT: '8787',
    }

    const fakeDoctorKey = ['tskey', 'never', 'echo'].join('-')
    const notInstalled = await doctorMod.runDoctor(['--json'], baseEnv, {
      tailscaleRunner: async () => ({ code: 127, stdout: '', stderr: fakeDoctorKey }),
    })
    expect(notInstalled.ok).toBe(true)
    const niCheck = notInstalled.checks.find((c: { id: string }) => c.id === 'tailscale_https')
    expect(niCheck).toMatchObject({ id: 'tailscale_https', status: 'info' })
    expect(JSON.stringify(notInstalled)).not.toContain(fakeDoctorKey)

    const ready = await doctorMod.runDoctor(['--json'], baseEnv, {
      tailscaleRunner: async () => ({
        code: 0,
        stdout: JSON.stringify({
          BackendState: 'Running',
          Self: { DNSName: 'hub.demo.ts.net.', TailscaleIPs: ['100.64.0.1'], CapMap: { https: [] } },
        }),
        stderr: '',
      }),
    })
    const readyCheck = ready.checks.find((c: { id: string }) => c.id === 'tailscale_https')
    expect(readyCheck).toMatchObject({ id: 'tailscale_https', status: 'ok' })
    expect(readyCheck?.hint).toContain('tailscale serve --bg --https=443 http://127.0.0.1:8787')
    expect(readyCheck?.hint).toContain('https://hub.demo.ts.net')

    const disabled = await doctorMod.runDoctor(['--json'], baseEnv, {
      tailscaleRunner: async () => ({
        code: 0,
        stdout: JSON.stringify({
          BackendState: 'Running',
          Self: { DNSName: 'hub.demo.ts.net.', TailscaleIPs: ['100.64.0.1'], CapMap: {} },
          CertDomains: [],
        }),
        stderr: '',
      }),
    })
    const disCheck = disabled.checks.find((c: { id: string }) => c.id === 'tailscale_https')
    expect(disCheck).toMatchObject({ id: 'tailscale_https', status: 'warn' })
  })
})
