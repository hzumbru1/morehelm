/**
 * Hub sandbox policy validation, device/conversation API wiring, audited tool
 * auto-approval in `AcpHarness`, and `routes/chat.ts` enforcement tests
 * (Plan 1 Task 2, Review Focus #2, #3, #4).
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket, { WebSocketServer } from 'ws'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type {
  Conversation,
  ConversationApprovalMode,
  Device,
  DeviceSandboxMode,
  StreamEvent,
} from '@morehelm/shared'
import type { Db } from '../src/db.js'
import { AUDIT_ACTIONS } from '../src/audit.js'
import { AcpHarness, findAllowOnceOption, type AcpHarnessOptions, type AcpSession } from '../src/acp/acp.js'
import { computeAcpConfigFingerprint, createAcpSessionPool } from '../src/acp/session-pool.js'
import { createCadMcpRegistry } from '../src/cad-mcp.js'
import { ALLOW_LOCAL_TERMINAL_ENV } from '../src/device/local.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { registerAuthRoutes, ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { registerChatRoutes } from '../src/routes/chat.js'
import { registerConversationRoutes } from '../src/routes/conversations.js'
import {
  connectHubOpenTerminalDevice,
  registerDeviceRoutes,
  rowToDeviceSummary,
} from '../src/routes/devices.js'
import { registerOrgGovernanceRoutes } from '../src/routes/org-governance.js'
import {
  deviceSandboxPolicyFromRow,
  isHubGuiToolName,
  parseConversationApprovalMode,
  parseDeviceSandboxPolicy,
  isEditInsideFolder,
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
    expect(validateSandboxWorkspaceRoot('/srv/morehelm/workspaces/team-a')).toBe(
      '/srv/morehelm/workspaces/team-a',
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
        network: 'full',
        workspaceRoot: '/opt/repos/app',
      }),
    ).toEqual({
      mode: 'read-only',
      backend: 'container',
      network: 'full',
      workspaceRoot: '/opt/repos/app',
    })

    // Unimplemented network='allowlist' is rejected on write when mode != 'none',
    // while existing DB reads remain resilient.
    expect(() =>
      parseDeviceSandboxPolicy({
        mode: 'read-only',
        backend: 'container',
        network: 'allowlist',
        workspaceRoot: '/opt/repos/app',
      }),
    ).toThrow("Network allowlist mode is not yet enforced; choose 'none' or 'full'.")
    expect(
      deviceSandboxPolicyFromRow({
        sandbox_mode: 'workspace',
        sandbox_backend: 'container',
        sandbox_network: 'allowlist',
        sandbox_workspace_root: '/opt/repos/app',
      }),
    ).toEqual({
      mode: 'workspace',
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

  it('parseConversationApprovalMode accepts only ask | auto_edits | auto_sandbox | auto_all', () => {
    expect(parseConversationApprovalMode('ask')).toBe('ask')
    expect(parseConversationApprovalMode('auto_edits')).toBe('auto_edits')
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
    expect(isHubGuiToolName('morehelm-desktop_desktop_type')).toBe(true)
    expect(isHubGuiToolName('chrome_click')).toBe(true)
    expect(isHubGuiToolName('morehelm-chrome_chrome_fill')).toBe(true)
    expect(isHubGuiToolName('edit')).toBe(false)

    for (const toolName of [
      'morehelm-desktop_desktop_click',
      'morehelm-chrome_chrome_click',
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

describe('Accept edits (auto_edits)', () => {
  const inside = (
    path: unknown,
    { cwd = '/Users/alice/app', name = 'edit', locations }: { cwd?: string; name?: string; locations?: { path: string }[] } = {},
  ) => isEditInsideFolder({ name, rawInput: typeof path === 'string' ? { path } : path, locations }, cwd)

  it('recognises edits inside the chat folder, relative or absolute, on any system', () => {
    expect(inside('src/a.ts')).toBe(true)
    expect(inside('/Users/alice/app/src/a.ts')).toBe(true)
    expect(inside({ filePath: 'src/a.ts' }, { name: 'write' })).toBe(true)
    expect(inside({ patchText: '*** Begin Patch\n*** Update File: a.ts\n*** Add File: b/c.ts\n*** End Patch' }, { name: 'patch' })).toBe(true)
    expect(inside('src\\a.ts', { cwd: 'C:\\Users\\alice\\app' })).toBe(true)
    expect(inside('c:/users/ALICE/app/a.ts', { cwd: 'C:\\Users\\alice\\app' })).toBe(true)
  })

  it('knows the edit tools and argument names Claude uses', () => {
    expect(inside({ file_path: '/Users/alice/app/a.ts' }, { name: 'Edit' })).toBe(true)
    expect(inside({ file_path: 'a.ts' }, { name: 'Write' })).toBe(true)
    for (const file_path of ['../b.ts', '.claude/settings.json', '.codex/config.toml', '.mcp.json']) {
      expect(inside({ file_path }, { name: 'Edit' }), file_path).toBe(false)
    }
    // Claude names a server's tools `mcp__<server>__<tool>`.
    expect(isHubGuiToolName('mcp__morehelm-desktop__desktop_click')).toBe(true)
    expect(isHubGuiToolName('mcp__morehelm-chrome__chrome_click')).toBe(true)
  })

  it('refuses paths that leave the folder or cannot be placed', () => {
    for (const path of ['../b.ts', 'src/../../b.ts', '/etc/hosts', '/Users/alice/app-other/a.ts', '~/.zshrc', '.', '', 'a\0b']) {
      expect(inside(path), path).toBe(false)
    }
    expect(inside('D:\\a.ts', { cwd: 'C:\\Users\\alice\\app' })).toBe(false)
    expect(inside({})).toBe(false)
    expect(inside(null)).toBe(false)
    expect(inside({ path: 'a.ts', filePath: '/etc/hosts' })).toBe(false)
    expect(inside('a.ts', { locations: [{ path: '/etc/hosts' }] })).toBe(false)
    expect(inside({ patchText: '*** Update File: a.ts\n*** Move to: ../b.ts' }, { name: 'patch' })).toBe(false)
    expect(inside({ patchText: 'not a patch' }, { name: 'patch' })).toBe(false)
  })

  it('refuses a folder too broad to be a project, and tools that are not edits', () => {
    for (const cwd of ['/', '/Users/alice', '/home/alice', 'C:\\', 'relative', '']) {
      expect(inside('a.ts', { cwd }), cwd).toBe(false)
    }
    expect(inside('a.ts', { name: 'bash' })).toBe(false)
    expect(inside('a.ts', { name: 'github_edit' })).toBe(false)
  })

  it('still asks for files that decide what runs or what the agent may do', () => {
    for (const path of ['.git/hooks/pre-commit', 'sub/.git/config', '.GIT/config', '.opencode/plugin/x.ts', 'opencode.json', 'opencode.jsonc']) {
      expect(inside(path), path).toBe(false)
    }
    expect(inside('.github/workflows/ci.yml')).toBe(true)
    expect(inside('.gitignore')).toBe(true)
  })

  it('approves only those edits, below plan mode, sandbox and workspace rules', () => {
    const base = {
      approvalMode: 'auto_edits' as const,
      planMode: false,
      deviceSandboxMode: 'none' as const,
      allowAutoApproveUnsandboxed: true,
      toolName: 'edit',
      isReadOnlyTool: false,
      isHubGuiTool: false,
      editInsideFolder: true,
    }
    expect(resolveEffectiveApprovalDecision(base)).toBe('auto_approve')
    expect(resolveEffectiveApprovalDecision({ ...base, editInsideFolder: false })).toBe('ask')
    expect(resolveEffectiveApprovalDecision({ ...base, editInsideFolder: undefined })).toBe('ask')
    expect(resolveEffectiveApprovalDecision({ ...base, planMode: true })).toBe('deny_plan')
    expect(resolveEffectiveApprovalDecision({ ...base, deviceSandboxMode: 'read-only' })).toBe('deny_readonly')
    expect(resolveEffectiveApprovalDecision({ ...base, isHubGuiTool: true })).toBe('ask')
    expect(resolveEffectiveApprovalDecision({ ...base, allowAutoApproveUnsandboxed: false })).toBe('ask')
    expect(
      resolveEffectiveApprovalDecision({ ...base, allowAutoApproveUnsandboxed: false, deviceSandboxMode: 'workspace' }),
    ).toBe('auto_approve')
    // Asking stays asking, wherever the edit is.
    expect(resolveEffectiveApprovalDecision({ ...base, approvalMode: 'ask' })).toBe('ask')
  })
})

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

  it('AcpHarness accepts an edit in the chat folder under auto_edits, and still asks for everything else', async () => {
    const run = (scenario: string | undefined, cwd: string | undefined, allowed = true) =>
      runHarness({
        command: fixtureCommand(scenario),
        approvalMode: 'auto_edits',
        deviceSandboxMode: 'none',
        ...(cwd ? { cwd } : {}),
        isAutoApproveUnsandboxedAllowed: async () => allowed,
      })
    const asked = (events: StreamEvent[]) => events.some((e) => e.type === 'permission.request')
    const folder = mkdtempSync(join(tmpdir(), 'auto-edits-'))
    try {
      const edit = await run('edit', folder)
      expect(asked(edit.events)).toBe(false)
      expect(edit.events).toContainEqual(
        expect.objectContaining({ type: 'permission.auto_approved', tool: 'edit', approvalMode: 'auto_edits' }),
      )
      expect(asked((await run(undefined, folder)).events)).toBe(true)
      expect(asked((await run('edit', homedir())).events)).toBe(true)
      expect(asked((await run('edit', folder, false)).events)).toBe(true)
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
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

  it('AcpHarness read-only tool_call / tool_call_update backstop stops mutating tools even when agent skips session/request_permission', async () => {
    for (const scenario of ['terminal-only', 'late-args'] as const) {
      const { events } = await runHarness({
        command: fixtureCommand(scenario),
        planMode: false,
        approvalMode: 'auto_all',
        deviceSandboxMode: 'read-only',
        allowAutoApproveUnsandboxed: true,
      })
      expect(events.some((e) => e.type === 'tool.result'), scenario).toBe(false)
      const err = events.find(
        (e): e is Extract<StreamEvent, { type: 'error' }> => e.type === 'error',
      )
      expect(err?.message, scenario).toMatch(/Read-only sandbox/i)
    }
  })

  it('AcpHarness consults live isAutoApproveUnsandboxedAllowed on in-flight permission requests', async () => {
    let liveAllowed = true
    const audited: unknown[] = []
    const events: StreamEvent[] = []
    const harness = new AcpHarness({
      command: fixtureCommand('edit'),
      approvalMode: 'auto_all',
      deviceSandboxMode: 'none',
      allowAutoApproveUnsandboxed: true,
      isAutoApproveUnsandboxedAllowed: async () => liveAllowed,
      onAutoApprovedTool: (info) => audited.push(info),
    })

    // Flip governance BEFORE the tool permission request arrives during this in-flight turn.
    liveAllowed = false
    await harness.start({ conversationId: 'conv-live-gov', text: 'edit now' }, (event) => {
      events.push(event)
      if (event.type === 'permission.request') {
        harness.respondPermission(event.id, 'reject_once')
      }
    })
    expect(events.some((e) => e.type === 'permission.request')).toBe(true)
    expect(events.some((e) => e.type === 'permission.auto_approved')).toBe(false)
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
          network: 'full',
          workspaceRoot: `${secretWorkspacePath}/`,
        },
      },
    })
    expect(createdRes.statusCode).toBe(200)
    const created = createdRes.json() as Device
    expect(created.sandbox).toEqual({
      mode: 'workspace',
      backend: 'container',
      network: 'full',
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
      network: 'full',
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

    // Accept edits is stored and read back by both routes.
    const created = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: { deviceId: device.id, harness: 'mock', approvalMode: 'auto_edits', planMode: true },
    })
    expect(created.json()).toMatchObject({ approvalMode: 'auto_edits', planMode: true })
    const kept = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${(created.json() as Conversation).id}`,
      headers: { cookie: alice.cookie },
      payload: { planMode: false },
    })
    expect(kept.json()).toMatchObject({ approvalMode: 'auto_edits' })
  })

  it('POST /api/conversations/:id/prompt refuses runs on sandboxMode=none device when org requireSandboxedDevices=true', async () => {
    const alice = await registerUser(app, 'alice-gov@example.com', 'Alice')
    const devRes = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
      payload: { name: 'Unsandboxed Node', kind: 'open-terminal' },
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

    // Configuring a workspace sandbox on the open-terminal device allows the run to proceed.
    const patchDev = await app.inject({
      method: 'PATCH',
      url: `/api/devices/${device.id}`,
      headers: { cookie: alice.cookie },
      payload: {
        sandbox: {
          mode: 'workspace',
          backend: 'os-native',
          network: 'none',
          workspaceRoot: '/opt/morehelm/workspace',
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
    const fakeOt = await startMiniFakeOpenTerminal('edit')
    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' })
      const alice = await registerUser(app, 'alice-sse@example.com', 'Alice')

      const devRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: alice.cookie },
        payload: {
          name: 'Sandboxed Remote',
          kind: 'open-terminal',
          baseUrl: fakeOt.baseUrl,
          token: fakeOt.token,
          sandbox: {
            mode: 'workspace',
            backend: 'os-native',
            network: 'none',
            workspaceRoot: '/opt/morehelm/sandbox-project',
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
    } finally {
      await fakeOt.close()
    }
  })

  it('rejects sandbox.mode != none on kind=local, forces local runtime mode to none, gates read-only git writes & mutating MCPs, supports sandbox in pair/claim + hub env, and fingerprints warm ACP policy changes', async () => {
    const alice = await registerUser(app, 'alice-hardening@example.com', 'Alice')

    // 1. POST & PATCH reject sandbox.mode != 'none' for kind='local'.
    const badLocalCreate = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
      payload: {
        name: 'Bad Local',
        kind: 'local',
        sandbox: {
          mode: 'workspace',
          backend: 'os-native',
          network: 'none',
          workspaceRoot: '/opt/morehelm/local-work',
        },
      },
    })
    expect(badLocalCreate.statusCode).toBe(400)

    const localDev = (
      await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: alice.cookie },
        payload: { name: 'Real Local', kind: 'local' },
      })
    ).json() as Device
    const badLocalPatch = await app.inject({
      method: 'PATCH',
      url: `/api/devices/${localDev.id}`,
      headers: { cookie: alice.cookie },
      payload: {
        sandbox: {
          mode: 'read-only',
          backend: 'os-native',
          network: 'none',
          workspaceRoot: '/opt/morehelm/local-work',
        },
      },
    })
    expect(badLocalPatch.statusCode).toBe(400)

    // Even if a legacy DB row has kind='local' with sandbox_mode='workspace', runtime forces 'none'.
    await db.run(
      `UPDATE devices SET sandbox_mode = 'workspace', sandbox_workspace_root = '/opt/legacy' WHERE id = $1`,
      [localDev.id],
    )
    const convLocal = (
      await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: { cookie: alice.cookie },
        payload: { deviceId: localDev.id, harness: 'mock' },
      })
    ).json() as Conversation
    await app.inject({
      method: 'PUT',
      url: '/api/org/governance',
      headers: { cookie: alice.cookie },
      payload: { requireSandboxedDevices: true },
    })
    const refusedLegacyLocal = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convLocal.id}/prompt`,
      headers: { cookie: alice.cookie },
      payload: { text: 'hello legacy local' },
    })
    expect(refusedLegacyLocal.statusCode).toBe(403)
    await app.inject({
      method: 'PUT',
      url: '/api/org/governance',
      headers: { cookie: alice.cookie },
      payload: { requireSandboxedDevices: false },
    })

    // 2. Read-only open-terminal device blocks git commit & git PR with 403 and skips morehelm-cad.
    const roDev = (
      await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: alice.cookie },
        payload: {
          name: 'RO Node',
          kind: 'open-terminal',
          baseUrl: 'http://127.0.0.1:18080',
          token: 'ro-token',
          sandbox: {
            mode: 'read-only',
            backend: 'os-native',
            network: 'none',
            workspaceRoot: '/opt/morehelm/ro-repo',
          },
        },
      })
    ).json() as Device
    const roCommit = await app.inject({
      method: 'POST',
      url: `/api/devices/${roDev.id}/git/commit`,
      headers: { cookie: alice.cookie },
      payload: { message: 'nope' },
    })
    expect(roCommit.statusCode).toBe(403)
    const roPr = await app.inject({
      method: 'POST',
      url: `/api/devices/${roDev.id}/git/pr`,
      headers: { cookie: alice.cookie },
      payload: { title: 'nope' },
    })
    expect(roPr.statusCode).toBe(403)

    // Verify read-only device does not attach morehelm-cad in routes/chat.ts.
    const cadMcp = createCadMcpRegistry()
    const pool = createAcpSessionPool<AcpSession>({ sweepIntervalMs: 0 })
    let disposedConvIds: string[] = []
    const origDispose = pool.disposeForConversation.bind(pool)
    pool.disposeForConversation = async (orgId, convId) => {
      disposedConvIds.push(convId)
      return origDispose(orgId, convId)
    }
    const appWithCad = Fastify({ forceCloseConnections: true })
    await appWithCad.register(cookie)
    registerAuthRoutes(appWithCad, db)
    registerDeviceRoutes(appWithCad, db)
    registerConversationRoutes(appWithCad, db, { acpSessionPool: pool })
    registerChatRoutes(appWithCad, db, {
      cadMcp,
      cadRunnerAvailable: true,
      acpSessionPool: pool,
      enforceLegalAcceptance: false,
    })
    await appWithCad.ready()
    try {
      const roConv = (
        await appWithCad.inject({
          method: 'POST',
          url: '/api/conversations',
          headers: { cookie: alice.cookie },
          payload: { deviceId: roDev.id, harness: 'mock' },
        })
      ).json() as Conversation
      const roCadPrompt = await appWithCad.inject({
        method: 'POST',
        url: `/api/conversations/${roConv.id}/prompt`,
        headers: { cookie: alice.cookie },
        payload: { text: 'design a 3d bracket' },
      })
      expect(roCadPrompt.statusCode).toBe(202)
      expect(cadMcp.activeCount()).toBe(0)

      // 3. PATCH /api/conversations/:id changing approvalMode disposes pooled warm ACP session.
      disposedConvIds = []
      const patchMode = await appWithCad.inject({
        method: 'PATCH',
        url: `/api/conversations/${roConv.id}`,
        headers: { cookie: alice.cookie },
        payload: { approvalMode: 'auto_all' },
      })
      expect(patchMode.statusCode).toBe(200)
      expect(disposedConvIds).toContain(roConv.id)
    } finally {
      await appWithCad.close()
      await pool.disposeAll()
    }

    // 4. POST /api/pair/claim accepts & validates sandbox policy (without burning code on 400).
    const mintRes = await app.inject({
      method: 'POST',
      url: '/api/devices/pairing-codes',
      headers: { cookie: alice.cookie },
    })
    expect(mintRes.statusCode).toBe(200)
    const { code } = mintRes.json() as { code: string }

    const badClaim = await app.inject({
      method: 'POST',
      url: '/api/pair/claim',
      payload: {
        code,
        name: 'Paired Bad',
        baseUrl: 'http://127.0.0.1:18081',
        token: 'pair-tok-1',
        sandbox: {
          mode: 'workspace',
          backend: 'os-native',
          network: 'allowlist',
          workspaceRoot: '/opt/morehelm/paired',
        },
      },
    })
    expect(badClaim.statusCode).toBe(400)

    const goodClaim = await app.inject({
      method: 'POST',
      url: '/api/pair/claim',
      payload: {
        code,
        name: 'Paired Good',
        baseUrl: 'http://127.0.0.1:18081',
        token: 'pair-tok-1',
        sandbox: {
          mode: 'workspace',
          backend: 'os-native',
          network: 'full',
          workspaceRoot: '/opt/morehelm/paired',
        },
      },
    })
    expect(goodClaim.statusCode).toBe(200)
    const { deviceId: pairedDeviceId } = goodClaim.json() as { deviceId: string }
    const listedDevices = (
      await app.inject({ method: 'GET', url: '/api/devices', headers: { cookie: alice.cookie } })
    ).json() as Device[]
    expect(listedDevices.find((d) => d.id === pairedDeviceId)?.sandbox).toEqual({
      mode: 'workspace',
      backend: 'os-native',
      network: 'full',
      workspaceRoot: '/opt/morehelm/paired',
    })

    // 5. connectHubOpenTerminalDevice reads MOREHELM_HUB_SANDBOX_* env vars.
    const hubDev = await connectHubOpenTerminalDevice(db, alice.orgId, alice.id, null, {
      MOREHELM_HUB_OPEN_TERMINAL_URL: 'http://127.0.0.1:18082',
      MOREHELM_HUB_OPEN_TERMINAL_TOKEN: 'hub-ot-token',
      MOREHELM_HUB_OPEN_TERMINAL_NAME: 'Hub Sandbox Node',
      MOREHELM_HUB_SANDBOX_MODE: 'workspace',
      MOREHELM_HUB_SANDBOX_BACKEND: 'container',
      MOREHELM_HUB_SANDBOX_NETWORK: 'full',
      MOREHELM_HUB_SANDBOX_ROOT: '/srv/morehelm/hub-work',
    })
    expect(hubDev?.sandbox).toEqual({
      mode: 'workspace',
      backend: 'container',
      network: 'full',
      workspaceRoot: '/srv/morehelm/hub-work',
    })

    // 6. computeAcpConfigFingerprint changes on approvalMode, deviceSandboxMode, and allowAutoApproveUnsandboxed.
    const baseFp = computeAcpConfigFingerprint({
      model: 'openai/gpt-test',
      cwd: '/work',
      planMode: false,
      computerUse: false,
      mcpSignature: '',
      sharedModelSlug: null,
      approvalMode: 'ask',
      deviceSandboxMode: 'none',
      allowAutoApproveUnsandboxed: true,
    })
    expect(
      computeAcpConfigFingerprint({
        model: 'openai/gpt-test',
        cwd: '/work',
        planMode: false,
        computerUse: false,
        mcpSignature: '',
        sharedModelSlug: null,
        approvalMode: 'auto_all',
        deviceSandboxMode: 'none',
        allowAutoApproveUnsandboxed: true,
      }),
    ).not.toBe(baseFp)
    expect(
      computeAcpConfigFingerprint({
        model: 'openai/gpt-test',
        cwd: '/work',
        planMode: false,
        computerUse: false,
        mcpSignature: '',
        sharedModelSlug: null,
        approvalMode: 'ask',
        deviceSandboxMode: 'workspace',
        allowAutoApproveUnsandboxed: true,
      }),
    ).not.toBe(baseFp)
    expect(
      computeAcpConfigFingerprint({
        model: 'openai/gpt-test',
        cwd: '/work',
        planMode: false,
        computerUse: false,
        mcpSignature: '',
        sharedModelSlug: null,
        approvalMode: 'ask',
        deviceSandboxMode: 'none',
        allowAutoApproveUnsandboxed: false,
      }),
    ).not.toBe(baseFp)
  })
})

async function startMiniFakeOpenTerminal(scenario: string): Promise<{
  baseUrl: string
  token: string
  close(): Promise<void>
}> {
  const token = 'mini-fake-ot-token'
  const children = new Set<ChildProcess>()
  const sessions = new Map<
    string,
    {
      child: ChildProcess
      output: Array<{ sequence: number; data: string }>
      nextOutputSequence: number
      peer: WebSocket | null
      stdoutBuffer: string
    }
  >()
  const wss = new WebSocketServer({ noServer: true })
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/agents') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          protocol_version: 1,
          agents: [
            {
              id: 'opencode',
              name: 'OpenCode',
              available: true,
              models: [{ id: 'anthropic/claude-test', name: 'Anthropic / Claude Test' }],
            },
          ],
        }),
      )
      return
    }
    if (req.method === 'POST' && url.pathname === '/agents/opencode/sessions') {
      const sid = `sid-${sessions.size + 1}`
      const child = spawn(process.execPath, [FIXTURE, `--scenario=${scenario}`], {
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      children.add(child)
      const rec = {
        child,
        output: [] as Array<{ sequence: number; data: string }>,
        nextOutputSequence: 0,
        peer: null as WebSocket | null,
        stdoutBuffer: '',
      }
      child.stdout?.on('data', (chunk: Buffer) => {
        rec.stdoutBuffer += chunk.toString('utf8')
        let nl = rec.stdoutBuffer.indexOf('\n')
        while (nl !== -1) {
          const line = rec.stdoutBuffer.slice(0, nl + 1)
          rec.stdoutBuffer = rec.stdoutBuffer.slice(nl + 1)
          rec.nextOutputSequence += 1
          rec.output.push({ sequence: rec.nextOutputSequence, data: line })
          if (rec.peer && rec.peer.readyState === WebSocket.OPEN) {
            rec.peer.send(JSON.stringify({ type: 'output', sequence: rec.nextOutputSequence, data: line }))
          }
          nl = rec.stdoutBuffer.indexOf('\n')
        }
      })
      child.stderr?.on('data', () => undefined)
      child.on('exit', (code) => {
        if (rec.peer && rec.peer.readyState === WebSocket.OPEN) {
          rec.peer.send(JSON.stringify({ type: 'exit', code: code ?? null, error: null }))
          rec.peer.close(1000, 'agent exited')
        }
      })
      sessions.set(sid, rec)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: sid,
          agent: 'opencode',
          cwd: process.cwd(),
          running: true,
          resume_at: null,
          fork: false,
          protocol_version: 1,
        }),
      )
      return
    }
    const delMatch = /^\/agents\/sessions\/([^/]+)$/.exec(url.pathname)
    if (delMatch && req.method === 'DELETE') {
      const sid = decodeURIComponent(delMatch[1]!)
      const rec = sessions.get(sid)
      if (rec) {
        rec.child.kill('SIGKILL')
        sessions.delete(sid)
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ status: true }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const m = /^\/agents\/sessions\/([^/]+)\/connect$/.exec(url.pathname)
    const rec = m ? sessions.get(decodeURIComponent(m[1]!)) : undefined
    if (!rec) {
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      let authed = false
      ws.on('message', (raw) => {
        const frame = JSON.parse(raw.toString()) as Record<string, unknown>
        if (!authed) {
          if (frame.type === 'auth' && frame.token === token) {
            authed = true
            rec.peer = ws
            for (const out of rec.output) {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'output', sequence: out.sequence, data: out.data }))
              }
            }
          } else {
            ws.close(4401, 'bad token')
          }
          return
        }
        if (frame.type === 'input' && typeof frame.data === 'string') {
          rec.child.stdin?.write(`${frame.data.replace(/\n$/, '')}\n`)
          ws.send(JSON.stringify({ type: 'ack', sequence: frame.sequence }))
        } else if (frame.type === 'eof') {
          rec.child.stdin?.end()
        }
      })
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    token,
    close: async () => {
      for (const ws of wss.clients) ws.terminate()
      wss.close()
      for (const child of children) child.kill('SIGKILL')
      children.clear()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}
