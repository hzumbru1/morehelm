/**
 * Hub sandbox policy validation, device/conversation API wiring, audited tool
 * auto-approval in `AcpHarness`, and `routes/chat.ts` enforcement tests
 * (Plan 1 Task 2, Review Focus #2, #3, #4).
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type {
  Conversation,
  ConversationApprovalMode,
  Device,
  DeviceSandboxMode,
  StreamEvent,
} from '@overseeker/shared'
import type { Db } from '../src/db.js'
import { AUDIT_ACTIONS } from '../src/audit.js'
import { AcpHarness, findAllowOnceOption, type AcpHarnessOptions } from '../src/acp/acp.js'
import { ALLOW_LOCAL_TERMINAL_ENV } from '../src/device/local.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { registerAuthRoutes, ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { registerChatRoutes } from '../src/routes/chat.js'
import { registerConversationRoutes } from '../src/routes/conversations.js'
import { registerDeviceRoutes, rowToDeviceSummary } from '../src/routes/devices.js'
import { registerOrgGovernanceRoutes } from '../src/routes/org-governance.js'
import {
  isHubGuiToolName,
  parseConversationApprovalMode,
  parseDeviceSandboxPolicy,
  resolveEffectiveApprovalDecision,
  validateSandboxWorkspaceRoot,
} from '../src/sandbox-policy.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { BadRequestError } from '../src/tenancy.js'
import { createTestDb } from './helpers/db.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const TEST_INSTANCE_SECRET_KEY = '42'.repeat(32)

function quoteArg(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

function fixtureCommand(scenario?: string): string {
  const base = `${quoteArg(process.execPath)} ${quoteArg(FIXTURE)}`
  return scenario ? `${base} --scenario=${scenario}` : base
}

interface SessionUserBody {
  user: { id: string; email: string; name: string }
  org: { id: string; name: string; slug: string }
  role: string
}

interface TestUser {
  id: string
  orgId: string
  cookie: string
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function buildTestApp(db: Db): Promise<FastifyInstance> {
  const app = Fastify({ forceCloseConnections: true })
  await app.register(cookie)
  registerAuthRoutes(app, db)
  registerDeviceRoutes(app, db)
  registerConversationRoutes(app, db)
  registerOrgGovernanceRoutes(app, db)
  registerChatRoutes(app, db, { enforceLegalAcceptance: false })
  await app.ready()
  return app
}

async function registerUser(
  app: FastifyInstance,
  email: string,
  name: string,
): Promise<TestUser> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'Password1234!', name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUserBody
  return { id: body.user.id, orgId: body.org.id, cookie: sessionCookie(res) }
}

interface SseClient {
  events: StreamEvent[]
  done: Promise<void>
  close(): void
}

async function openEvents(
  baseUrl: string,
  user: TestUser,
  conversationId: string,
): Promise<SseClient> {
  const controller = new AbortController()
  const response = await fetch(`${baseUrl}/api/conversations/${conversationId}/events`, {
    headers: { cookie: user.cookie, accept: 'text/event-stream' },
    signal: controller.signal,
  })
  expect(response.status).toBe(200)
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  const client: SseClient = {
    events: [],
    done: Promise.resolve(),
    close: () => controller.abort(),
  }
  client.done = (async () => {
    let buffer = ''
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let boundary = buffer.indexOf('\n\n')
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 2)
          for (const line of frame.split('\n')) {
            if (line.startsWith('data: ')) {
              client.events.push(JSON.parse(line.slice(6)) as StreamEvent)
            }
          }
          boundary = buffer.indexOf('\n\n')
        }
      }
    } catch {
      /* aborted */
    }
  })()
  return client
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor: condition not met in time')
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

/* ------------------------------------------------------------------ */
/* Pure sandbox policy validation                                      */
/* ------------------------------------------------------------------ */

describe('sandbox-policy validation helpers', () => {
  it('validateSandboxWorkspaceRoot rejects relative paths, .. traversal, control chars, /, C:\\, and home dir', () => {
    const hostHome = homedir()
    const invalidPaths = [
      '',
      '   ',
      'workspace',
      './workspace',
      '../workspace',
      'relative/path/here',
      'C:work',
      '/opt/work/../etc',
      '/opt/work/..',
      '/../etc',
      'C:\\Users\\alice\\work\\..\\secret',
      '/opt/work\n/etc',
      '/opt/work\r',
      '/opt/work\0',
      '/opt/work\tdir',
      '/opt/work\u2028dir',
      '/',
      '///',
      '/.',
      'C:\\',
      'C:/',
      'c:\\\\',
      '~',
      '~/',
      '~/projects',
      '~\\projects',
      '/Users',
      '/Users/alice',
      '/Users/alice/',
      '/users/alice',
      '/Users/alice/.',
      '/home',
      '/home/bob',
      '/home/bob/',
      '/root',
      '/root/',
      'C:\\Users',
      'C:\\Users\\alice',
      'C:/Users/alice/',
      '//server/share',
      '\\\\server\\share',
      hostHome,
    ]
    for (const bad of invalidPaths) {
      expect(() => validateSandboxWorkspaceRoot(bad), `expected reject for ${JSON.stringify(bad)}`).toThrow(
        BadRequestError,
      )
    }

    // Valid absolute project workspace paths pass and normalize cleanly.
    expect(validateSandboxWorkspaceRoot('/Users/alice/projects/cad/')).toBe(
      '/Users/alice/projects/cad',
    )
    expect(validateSandboxWorkspaceRoot('/home/bob/work')).toBe('/home/bob/work')
    expect(validateSandboxWorkspaceRoot('/srv/overseeker/workspaces/team-a')).toBe(
      '/srv/overseeker/workspaces/team-a',
    )
    expect(validateSandboxWorkspaceRoot('/opt/work/foo..bar')).toBe('/opt/work/foo..bar')
    expect(validateSandboxWorkspaceRoot('C:\\Users\\alice\\CAD\\bracket\\')).toBe(
      'C:\\Users\\alice\\CAD\\bracket',
    )
    expect(validateSandboxWorkspaceRoot('D:/work/demo')).toBe('D:\\work\\demo')
  })

  it('parseDeviceSandboxPolicy validates enum fields, requires workspaceRoot when sandboxed, and strips it for none', () => {
    expect(
      parseDeviceSandboxPolicy({
        mode: 'none',
        backend: 'auto',
        network: 'none',
        workspaceRoot: '/Users/alice/projects/ignored',
      }),
    ).toEqual({ mode: 'none', backend: 'auto', network: 'none' })

    expect(
      parseDeviceSandboxPolicy({
        mode: 'workspace',
        workspaceRoot: '/Users/alice/projects/demo/',
      }),
    ).toEqual({
      mode: 'workspace',
      backend: 'auto',
      network: 'none',
      workspaceRoot: '/Users/alice/projects/demo',
    })

    expect(
      parseDeviceSandboxPolicy({
        mode: 'read-only',
        backend: 'container',
        network: 'allowlist',
        workspaceRoot: '/opt/repos/app',
      }),
    ).toEqual({
      mode: 'read-only',
      backend: 'container',
      network: 'allowlist',
      workspaceRoot: '/opt/repos/app',
    })

    expect(() => parseDeviceSandboxPolicy(null)).toThrow(BadRequestError)
    expect(() => parseDeviceSandboxPolicy({ mode: 'bogus' })).toThrow(BadRequestError)
    expect(() => parseDeviceSandboxPolicy({ mode: 'none', backend: 'docker' })).toThrow(
      BadRequestError,
    )
    expect(() => parseDeviceSandboxPolicy({ mode: 'none', network: 'open' })).toThrow(
      BadRequestError,
    )
    expect(() => parseDeviceSandboxPolicy({ mode: 'workspace' })).toThrow(BadRequestError)
    expect(() => parseDeviceSandboxPolicy({ mode: 'read-only', workspaceRoot: '/' })).toThrow(
      BadRequestError,
    )
  })

  it('parseConversationApprovalMode accepts only ask | auto_sandbox | auto_all', () => {
    expect(parseConversationApprovalMode('ask')).toBe('ask')
    expect(parseConversationApprovalMode('auto_sandbox')).toBe('auto_sandbox')
    expect(parseConversationApprovalMode('auto_all')).toBe('auto_all')
    for (const bad of ['', 'auto', 'always', null, undefined, 123, true]) {
      expect(() => parseConversationApprovalMode(bad)).toThrow(BadRequestError)
    }
  })

  it('findAllowOnceOption picks allow_once and never falls back to allow_always', () => {
    expect(
      findAllowOnceOption([
        { optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' },
        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
      ]),
    ).toBeNull()
    expect(
      findAllowOnceOption([
        { optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' },
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
      ]),
    ).toBe('allow_once')
  })
})

/* ------------------------------------------------------------------ */
/* resolveEffectiveApprovalDecision (Review Focus #3 & #4)             */
/* ------------------------------------------------------------------ */

describe('resolveEffectiveApprovalDecision', () => {
  it('planMode=true always wins over auto_all', () => {
    expect(
      resolveEffectiveApprovalDecision({
        approvalMode: 'auto_all',
        planMode: true,
        deviceSandboxMode: 'workspace',
        allowAutoApproveUnsandboxed: true,
        toolName: 'edit',
        isReadOnlyTool: false,
        isHubGuiTool: false,
      }),
    ).toBe('deny_plan')

    expect(
      resolveEffectiveApprovalDecision({
        approvalMode: 'auto_all',
        planMode: true,
        deviceSandboxMode: 'none',
        allowAutoApproveUnsandboxed: true,
        toolName: 'bash',
        isReadOnlyTool: false,
        isHubGuiTool: false,
      }),
    ).toBe('deny_plan')
  })

  it('read-only sandbox denies mutating tools even under auto_all', () => {
    expect(
      resolveEffectiveApprovalDecision({
        approvalMode: 'auto_all',
        planMode: false,
        deviceSandboxMode: 'read-only',
        allowAutoApproveUnsandboxed: true,
        toolName: 'edit',
        isReadOnlyTool: false,
        isHubGuiTool: false,
      }),
    ).toBe('deny_readonly')

    // Read-only tools are still allowed (and auto-approved when auto_sandbox/auto_all).
    expect(
      resolveEffectiveApprovalDecision({
        approvalMode: 'auto_sandbox',
        planMode: false,
        deviceSandboxMode: 'read-only',
        allowAutoApproveUnsandboxed: false,
        toolName: 'read',
        isReadOnlyTool: true,
        isHubGuiTool: false,
      }),
    ).toBe('auto_approve')
  })

  it('auto_sandbox falls back to ask on sandboxMode=none devices', () => {
    expect(
      resolveEffectiveApprovalDecision({
        approvalMode: 'auto_sandbox',
        planMode: false,
        deviceSandboxMode: 'none',
        allowAutoApproveUnsandboxed: true,
        toolName: 'edit',
        isReadOnlyTool: false,
        isHubGuiTool: false,
      }),
    ).toBe('ask')

    expect(
      resolveEffectiveApprovalDecision({
        approvalMode: 'auto_sandbox',
        planMode: false,
        deviceSandboxMode: 'workspace',
        allowAutoApproveUnsandboxed: false,
        toolName: 'edit',
        isReadOnlyTool: false,
        isHubGuiTool: false,
      }),
    ).toBe('auto_approve')
  })

  it('auto_all falls back to ask on sandboxMode=none when allowAutoApproveUnsandboxed=false', () => {
    expect(
      resolveEffectiveApprovalDecision({
        approvalMode: 'auto_all',
        planMode: false,
        deviceSandboxMode: 'none',
        allowAutoApproveUnsandboxed: false,
        toolName: 'edit',
        isReadOnlyTool: false,
        isHubGuiTool: false,
      }),
    ).toBe('ask')

    expect(
      resolveEffectiveApprovalDecision({
        approvalMode: 'auto_all',
        planMode: false,
        deviceSandboxMode: 'none',
        allowAutoApproveUnsandboxed: true,
        toolName: 'edit',
        isReadOnlyTool: false,
        isHubGuiTool: false,
      }),
    ).toBe('auto_approve')
  })

  it('computer-use / browser-bridge GUI tools still prompt (never silently auto-approved)', () => {
    expect(isHubGuiToolName('desktop_click')).toBe(true)
    expect(isHubGuiToolName('overseeker-desktop_desktop_type')).toBe(true)
    expect(isHubGuiToolName('chrome_click')).toBe(true)
    expect(isHubGuiToolName('overseeker-chrome_chrome_fill')).toBe(true)
    expect(isHubGuiToolName('edit')).toBe(false)

    for (const toolName of [
      'overseeker-desktop_desktop_click',
      'overseeker-chrome_chrome_click',
      'desktop_type',
      'chrome_fill',
    ]) {
      expect(
        resolveEffectiveApprovalDecision({
          approvalMode: 'auto_all',
          planMode: false,
          deviceSandboxMode: 'workspace',
          allowAutoApproveUnsandboxed: true,
          toolName,
          isReadOnlyTool: false,
          isHubGuiTool: isHubGuiToolName(toolName),
        }),
      ).toBe('ask')
    }
  })
})

/* ------------------------------------------------------------------ */
/* AcpHarness auto-approval, audit hook & defense-in-depth             */
/* ------------------------------------------------------------------ */

describe('AcpHarness auto-approval enforcement', () => {
  async function runHarness(
    options: AcpHarnessOptions & { planMode?: boolean; answer?: 'allow_once' | 'reject_once' },
  ): Promise<{ events: StreamEvent[]; harness: AcpHarness }> {
    const { planMode, answer, ...harnessOptions } = options
    const events: StreamEvent[] = []
    const harness = new AcpHarness(harnessOptions)
    await harness.start({ conversationId: 'conv-1', text: 'do work', planMode }, (event) => {
      events.push(event)
      if (event.type === 'permission.request') {
        harness.respondPermission(event.id, answer ?? 'allow_once')
      }
    })
    return { events, harness }
  }

  it('AcpHarness auto-approves with allow_once when allowed, emits permission.auto_approved, and calls onAutoApprovedTool audit hook', async () => {
    const audited: Array<{
      tool: string
      toolCallId: string
      mode: ConversationApprovalMode
      sandboxMode: DeviceSandboxMode
    }> = []

    const { events } = await runHarness({
      command: fixtureCommand('edit'),
      approvalMode: 'auto_sandbox',
      deviceSandboxMode: 'workspace',
      allowAutoApproveUnsandboxed: false,
      onAutoApprovedTool: (info) => audited.push(info),
    })

    // No interactive permission card was shown.
    expect(events.some((e) => e.type === 'permission.request')).toBe(false)

    // permission.auto_approved was emitted with exact metadata.
    const autoApproved = events.filter(
      (e): e is Extract<StreamEvent, { type: 'permission.auto_approved' }> =>
        e.type === 'permission.auto_approved',
    )
    expect(autoApproved).toEqual([
      {
        type: 'permission.auto_approved',
        tool: 'edit',
        toolCallId: 'tool-1',
        approvalMode: 'auto_sandbox',
        sandboxMode: 'workspace',
      },
    ])

    // Audit callback fired once without raw args.
    expect(audited).toEqual([
      {
        tool: 'edit',
        toolCallId: 'tool-1',
        mode: 'auto_sandbox',
        sandboxMode: 'workspace',
      },
    ])

    // Tool succeeded with allow_once.
    const result = events.find(
      (e): e is Extract<StreamEvent, { type: 'tool.result' }> => e.type === 'tool.result',
    )
    expect(result?.ok).toBe(true)
  })

  it('AcpHarness denies mutating edit under read-only sandbox even when approvalMode=auto_all', async () => {
    const audited: unknown[] = []
    const { events } = await runHarness({
      command: fixtureCommand('edit'),
      approvalMode: 'auto_all',
      deviceSandboxMode: 'read-only',
      allowAutoApproveUnsandboxed: true,
      onAutoApprovedTool: (info) => audited.push(info),
    })

    expect(events.some((e) => e.type === 'permission.auto_approved')).toBe(false)
    expect(events.some((e) => e.type === 'permission.request')).toBe(false)
    expect(audited).toHaveLength(0)
    // Fake agent saw cancelled permission outcome and did not execute the edit.
    expect(events.some((e) => e.type === 'tool.result')).toBe(false)
  })

  it('AcpHarness enforces planMode=true over approvalMode=auto_all on mutating edit', async () => {
    const audited: unknown[] = []
    const { events, harness } = await runHarness({
      command: fixtureCommand('edit'),
      planMode: true,
      approvalMode: 'auto_all',
      deviceSandboxMode: 'workspace',
      allowAutoApproveUnsandboxed: true,
      onAutoApprovedTool: (info) => audited.push(info),
    })

    expect(harness.info.planModeBlocked).toBeGreaterThanOrEqual(1)
    expect(events.some((e) => e.type === 'permission.auto_approved')).toBe(false)
    expect(audited).toHaveLength(0)
  })

  it('AcpHarness falls back to prompting for GUI tools and for auto_sandbox on unsandboxed devices', async () => {
    const audited: unknown[] = []
    const guiRun = await runHarness({
      command: fixtureCommand('desktop-type'),
      approvalMode: 'auto_all',
      deviceSandboxMode: 'workspace',
      allowAutoApproveUnsandboxed: true,
      onAutoApprovedTool: (info) => audited.push(info),
    })
    expect(guiRun.events.some((e) => e.type === 'permission.request')).toBe(true)
    expect(guiRun.events.some((e) => e.type === 'permission.auto_approved')).toBe(false)
    expect(audited).toHaveLength(0)

    const unsandboxedRun = await runHarness({
      command: fixtureCommand('edit'),
      approvalMode: 'auto_sandbox',
      deviceSandboxMode: 'none',
      allowAutoApproveUnsandboxed: true,
      onAutoApprovedTool: (info) => audited.push(info),
    })
    expect(unsandboxedRun.events.some((e) => e.type === 'permission.request')).toBe(true)
    expect(unsandboxedRun.events.some((e) => e.type === 'permission.auto_approved')).toBe(false)
    expect(audited).toHaveLength(0)
  })
})

/* ------------------------------------------------------------------ */
/* HTTP routes: devices, conversations, and chat enforcement           */
/* ------------------------------------------------------------------ */

describe('Device, Conversation & Chat sandbox/auto-approval routes', () => {
  let db: Db
  let app: FastifyInstance
  let savedInstanceSecretKey: string | undefined
  let savedAllowRegistration: string | undefined
  let savedAllowLocalTerminal: string | undefined
  let savedAcpCommand: string | undefined

  beforeEach(async () => {
    savedInstanceSecretKey = process.env[INSTANCE_SECRET_KEY_ENV]
    savedAllowRegistration = process.env[ALLOW_REGISTRATION_ENV]
    savedAllowLocalTerminal = process.env[ALLOW_LOCAL_TERMINAL_ENV]
    savedAcpCommand = process.env.ACP_COMMAND
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_INSTANCE_SECRET_KEY
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    process.env[ALLOW_LOCAL_TERMINAL_ENV] = '1'
    resetRateLimits()
    db = await createTestDb()
    app = await buildTestApp(db)
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    restoreEnv(INSTANCE_SECRET_KEY_ENV, savedInstanceSecretKey)
    restoreEnv(ALLOW_REGISTRATION_ENV, savedAllowRegistration)
    restoreEnv(ALLOW_LOCAL_TERMINAL_ENV, savedAllowLocalTerminal)
    restoreEnv('ACP_COMMAND', savedAcpCommand)
  })

  it('POST/PATCH /api/devices persists and returns DeviceSandboxPolicy; rejects invalid workspaceRoot when mode != none', async () => {
    const alice = await registerUser(app, 'alice-dev@example.com', 'Alice')

    // Rejects invalid workspaceRoot on POST when mode != none.
    for (const badSandbox of [
      { mode: 'workspace', backend: 'container', network: 'none' },
      { mode: 'workspace', backend: 'container', network: 'none', workspaceRoot: '/' },
      { mode: 'read-only', backend: 'os-native', network: 'none', workspaceRoot: '/Users/alice' },
      { mode: 'workspace', backend: 'auto', network: 'none', workspaceRoot: '../escape' },
      { mode: 'workspace', backend: 'auto', network: 'none', workspaceRoot: 'C:\\' },
    ]) {
      const badRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: alice.cookie },
        payload: { name: 'Bad Node', kind: 'open-terminal', sandbox: badSandbox },
      })
      expect(badRes.statusCode).toBe(400)
    }

    // Valid POST persists sandbox policy and returns it on GET /api/devices.
    const secretWorkspacePath = '/Users/alice/projects/secret-cad-folder'
    const createdRes = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
      payload: {
        name: 'CAD Node',
        kind: 'open-terminal',
        sandbox: {
          mode: 'workspace',
          backend: 'container',
          network: 'allowlist',
          workspaceRoot: `${secretWorkspacePath}/`,
        },
      },
    })
    expect(createdRes.statusCode).toBe(200)
    const created = createdRes.json() as Device
    expect(created.sandbox).toEqual({
      mode: 'workspace',
      backend: 'container',
      network: 'allowlist',
      workspaceRoot: secretWorkspacePath,
    })

    const listRes = await app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
    })
    expect(listRes.statusCode).toBe(200)
    const listed = listRes.json() as Device[]
    expect(listed.find((d) => d.id === created.id)?.sandbox).toEqual({
      mode: 'workspace',
      backend: 'container',
      network: 'allowlist',
      workspaceRoot: secretWorkspacePath,
    })

    // Non-owner summary strips workspaceRoot while keeping mode/backend/network.
    const summary = rowToDeviceSummary({
      id: created.id,
      org_id: created.orgId,
      owner_user_id: alice.id,
      disconnected_at: null,
      name: created.name,
      kind: created.kind,
      status: created.status,
      capabilities_json: JSON.stringify(created.capabilities),
      config_json: null,
      created_at: created.createdAt,
      sandbox_mode: 'workspace',
      sandbox_backend: 'container',
      sandbox_network: 'allowlist',
      sandbox_workspace_root: secretWorkspacePath,
    })
    expect(summary.sandbox).toEqual({
      mode: 'workspace',
      backend: 'container',
      network: 'allowlist',
    })

    // PATCH rejects unsafe workspaceRoot.
    const badPatch = await app.inject({
      method: 'PATCH',
      url: `/api/devices/${created.id}`,
      headers: { cookie: alice.cookie },
      payload: {
        sandbox: { mode: 'read-only', backend: 'os-native', network: 'none', workspaceRoot: '/root' },
      },
    })
    expect(badPatch.statusCode).toBe(400)

    // PATCH updates sandbox policy and writes device.sandbox_update audit without raw path.
    const updatedRes = await app.inject({
      method: 'PATCH',
      url: `/api/devices/${created.id}`,
      headers: { cookie: alice.cookie },
      payload: {
        sandbox: {
          mode: 'read-only',
          backend: 'os-native',
          network: 'none',
          workspaceRoot: '/opt/cad/readonly-repo',
        },
      },
    })
    expect(updatedRes.statusCode).toBe(200)
    expect((updatedRes.json() as Device).sandbox).toEqual({
      mode: 'read-only',
      backend: 'os-native',
      network: 'none',
      workspaceRoot: '/opt/cad/readonly-repo',
    })

    // PATCH back to mode='none' strips workspaceRoot cleanly.
    const noneRes = await app.inject({
      method: 'PATCH',
      url: `/api/devices/${created.id}`,
      headers: { cookie: alice.cookie },
      payload: {
        sandbox: {
          mode: 'none',
          backend: 'auto',
          network: 'full',
          workspaceRoot: '/opt/cad/readonly-repo',
        },
      },
    })
    expect(noneRes.statusCode).toBe(200)
    expect((noneRes.json() as Device).sandbox).toEqual({
      mode: 'none',
      backend: 'auto',
      network: 'full',
    })

    const auditRows = await db.all<{ action: string; metadata_json: string | null }>(
      `SELECT action, metadata_json FROM audit_events
        WHERE org_id = $1 AND action = $2
        ORDER BY created_at ASC, ctid ASC`,
      [alice.orgId, AUDIT_ACTIONS.deviceSandboxUpdate],
    )
    expect(auditRows.length).toBeGreaterThanOrEqual(2)
    const metas = auditRows.map((row) => JSON.parse(row.metadata_json ?? '{}'))
    expect(metas).toContainEqual({
      mode: 'read-only',
      backend: 'os-native',
      network: 'none',
      hasWorkspaceRoot: true,
    })
    expect(metas).toContainEqual({
      mode: 'none',
      backend: 'auto',
      network: 'full',
      hasWorkspaceRoot: false,
    })
    for (const row of auditRows) {
      expect(row.metadata_json).not.toContain(secretWorkspacePath)
      expect(row.metadata_json).not.toContain('/opt/cad/readonly-repo')
    }
  })

  it('GET/POST/PATCH /api/conversations persists and validates approvalMode', async () => {
    const alice = await registerUser(app, 'alice-conv@example.com', 'Alice')
    const devRes = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
      payload: { name: 'Local', kind: 'local' },
    })
    expect(devRes.statusCode).toBe(200)
    const device = devRes.json() as Device

    // Default approvalMode is 'ask'.
    const defaultConvRes = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: { deviceId: device.id, harness: 'mock' },
    })
    expect(defaultConvRes.statusCode).toBe(200)
    const defaultConv = defaultConvRes.json() as Conversation
    expect(defaultConv.approvalMode).toBe('ask')

    // Rejects invalid approvalMode on POST and PATCH.
    const badCreate = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: { deviceId: device.id, harness: 'mock', approvalMode: 'yolo' },
    })
    expect(badCreate.statusCode).toBe(400)

    const badPatch = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${defaultConv.id}`,
      headers: { cookie: alice.cookie },
      payload: { approvalMode: 'yolo' },
    })
    expect(badPatch.statusCode).toBe(400)

    // PATCH updates approvalMode and GET returns it.
    const patchedRes = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${defaultConv.id}`,
      headers: { cookie: alice.cookie },
      payload: { approvalMode: 'auto_sandbox' },
    })
    expect(patchedRes.statusCode).toBe(200)
    expect((patchedRes.json() as Conversation).approvalMode).toBe('auto_sandbox')

    const getRes = await app.inject({
      method: 'GET',
      url: `/api/conversations/${defaultConv.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(getRes.statusCode).toBe(200)
    expect((getRes.json() as Conversation).approvalMode).toBe('auto_sandbox')
  })

  it('POST /api/conversations/:id/prompt refuses runs on sandboxMode=none device when org requireSandboxedDevices=true', async () => {
    const alice = await registerUser(app, 'alice-gov@example.com', 'Alice')
    const devRes = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
      payload: { name: 'Unsandboxed Laptop', kind: 'local' },
    })
    expect(devRes.statusCode).toBe(200)
    const device = devRes.json() as Device
    expect(device.sandbox?.mode).toBe('none')

    const convRes = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: { deviceId: device.id, harness: 'mock' },
    })
    expect(convRes.statusCode).toBe(200)
    const conv = convRes.json() as Conversation

    // Admin enables requireSandboxedDevices.
    const govRes = await app.inject({
      method: 'PUT',
      url: '/api/org/governance',
      headers: { cookie: alice.cookie },
      payload: { requireSandboxedDevices: true },
    })
    expect(govRes.statusCode).toBe(200)

    // Prompt on sandboxMode='none' device is refused with 403 and clear message.
    const refused = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/prompt`,
      headers: { cookie: alice.cookie },
      payload: { text: 'hello' },
    })
    expect(refused.statusCode).toBe(403)
    expect((refused.json() as { error: string }).error).toBe(
      'Organization policy requires a sandboxed device; configure a workspace or read-only sandbox on this device.',
    )

    // Configuring a workspace sandbox on the device allows the run to proceed.
    const patchDev = await app.inject({
      method: 'PATCH',
      url: `/api/devices/${device.id}`,
      headers: { cookie: alice.cookie },
      payload: {
        sandbox: {
          mode: 'workspace',
          backend: 'os-native',
          network: 'none',
          workspaceRoot: '/opt/overseeker/workspace',
        },
      },
    })
    expect(patchDev.statusCode).toBe(200)

    const allowed = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/prompt`,
      headers: { cookie: alice.cookie },
      payload: { text: 'hello now sandboxed' },
    })
    expect(allowed.statusCode).toBe(202)
  })

  it('routes/chat.ts forwards permission.auto_approved over SSE, audits chat.tool_auto_approved without args, and enforces mid-conversation allowAutoApproveUnsandboxed=false', async () => {
    process.env.ACP_COMMAND = fixtureCommand('edit')
    const address = await app.listen({ port: 0, host: '127.0.0.1' })
    const alice = await registerUser(app, 'alice-sse@example.com', 'Alice')

    const devRes = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
      payload: {
        name: 'Sandboxed Local',
        kind: 'local',
        sandbox: {
          mode: 'workspace',
          backend: 'os-native',
          network: 'none',
          workspaceRoot: '/opt/overseeker/sandbox-project',
        },
      },
    })
    expect(devRes.statusCode).toBe(200)
    const device = devRes.json() as Device

    const convRes = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: {
        deviceId: device.id,
        harness: 'opencode',
        approvalMode: 'auto_sandbox',
      },
    })
    expect(convRes.statusCode).toBe(200)
    const conv = convRes.json() as Conversation

    const sse = await openEvents(address, alice, conv.id)
    try {
      const promptRes = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conv.id}/prompt`,
        headers: { cookie: alice.cookie },
        payload: { text: 'edit notes.txt with secret-prompt-canary' },
      })
      expect(promptRes.statusCode).toBe(202)
      await sse.done
    } finally {
      sse.close()
    }

    // SSE stream forwarded permission.auto_approved cleanly and completed without permission.request.
    expect(sse.events.some((e) => e.type === 'permission.request')).toBe(false)
    expect(sse.events).toContainEqual({
      type: 'permission.auto_approved',
      tool: 'edit',
      toolCallId: 'tool-1',
      approvalMode: 'auto_sandbox',
      sandboxMode: 'workspace',
    })

    // Audit row recorded chat.tool_auto_approved with metadata only (no args/prompts).
    const audits = await db.all<{ action: string; metadata_json: string | null }>(
      `SELECT action, metadata_json FROM audit_events
        WHERE org_id = $1 AND action = $2`,
      [alice.orgId, AUDIT_ACTIONS.toolAutoApproved],
    )
    expect(audits).toHaveLength(1)
    expect(JSON.parse(audits[0]!.metadata_json ?? '{}')).toEqual({
      conversationId: conv.id,
      deviceId: device.id,
      tool: 'edit',
      approvalMode: 'auto_sandbox',
      sandboxMode: 'workspace',
    })
    expect(audits[0]!.metadata_json).not.toContain('notes.txt')
    expect(audits[0]!.metadata_json).not.toContain('secret-prompt-canary')

    // Review Focus #4: switch device to 'none' and conversation to 'auto_all', then
    // admin disables allowAutoApproveUnsandboxed mid-conversation -> next turn must prompt!
    const patchDevNone = await app.inject({
      method: 'PATCH',
      url: `/api/devices/${device.id}`,
      headers: { cookie: alice.cookie },
      payload: { sandbox: { mode: 'none', backend: 'auto', network: 'none' } },
    })
    expect(patchDevNone.statusCode).toBe(200)

    const patchConvAutoAll = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${conv.id}`,
      headers: { cookie: alice.cookie },
      payload: { approvalMode: 'auto_all' },
    })
    expect(patchConvAutoAll.statusCode).toBe(200)

    const disableUnsandboxed = await app.inject({
      method: 'PUT',
      url: '/api/org/governance',
      headers: { cookie: alice.cookie },
      payload: { allowAutoApproveUnsandboxed: false },
    })
    expect(disableUnsandboxed.statusCode).toBe(200)

    // Send prompt2 first so Turn 1's finished-run replay buffer is cleared before opening SSE.
    const prompt2 = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/prompt`,
      headers: { cookie: alice.cookie },
      payload: { text: 'try editing after governance downgrade' },
    })
    expect(prompt2.statusCode).toBe(202)

    const sse2 = await openEvents(address, alice, conv.id)
    try {
      // Must pause on an interactive permission.request (NOT auto-approve).
      await waitFor(() => sse2.events.some((e) => e.type === 'permission.request'))
      expect(sse2.events.some((e) => e.type === 'permission.auto_approved')).toBe(false)

      const perm = sse2.events.find(
        (e): e is Extract<StreamEvent, { type: 'permission.request' }> =>
          e.type === 'permission.request',
      )!
      const answerRes = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conv.id}/permissions/${perm.id}`,
        headers: { cookie: alice.cookie },
        payload: { optionId: 'reject_once' },
      })
      expect(answerRes.statusCode).toBe(200)
      await sse2.done
    } finally {
      sse2.close()
    }

    // No additional chat.tool_auto_approved audit row was written for Turn 2.
    const auditsAfter = await db.all<{ action: string }>(
      `SELECT action FROM audit_events WHERE org_id = $1 AND action = $2`,
      [alice.orgId, AUDIT_ACTIONS.toolAutoApproved],
    )
    expect(auditsAfter).toHaveLength(1)
  })
})

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}
