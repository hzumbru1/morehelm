import { describe, expect, it } from 'vitest'
import {
  ASSISTANT_BUNDLE_VERSION,
  buildAssistantPromptBlock,
  dropQueuedPrompt,
  editQueuedPrompt,
  exportAssistantBundle,
  previewAssistantImport,
  renderConversationHtmlExport,
  reorderQueuedPrompts,
  type AssistantBundle,
} from '@overseeker/shared'

describe('Slice 46: assistants saved bundles', () => {
  it('strips private fields recursively while preserving unknown non-private fields', () => {
    const input: AssistantBundle = {
      version: 1,
      name: 'Incident Triage',
      instructions: 'Summarize alerts and propose next steps.',
      humanNotes: 'Owner note: ask Alice before paging.',
      starterPrompts: ['Triage latest Sev-1'],
      tags: ['ops', 'oncall'],
      lastUsedAt: '2026-12-19T12:00:00Z',
      preferredModel: 'anthropic/claude-sonnet-4-5',
      skills: ['log-analysis'],
      ownerUserId: 'user-123',
      deviceId: 'dev-456',
      credentials: { token: 'super-secret' },
      tokens: ['tok-1'],
      apiKey: 'sk-live-secret',
      secret: 'top-secret',
      headers: { Authorization: 'Bearer xyz' },
      env: { API_TOKEN: 'abc' },
      customMeta: {
        team: 'platform',
        nestedFlag: true,
        apiKey: 'nested-secret',
      },
      mcpServers: [
        {
          name: 'pagerduty',
          type: 'remote',
          url: 'https://mcp.example.com/pd',
          tools: ['list_incidents', 'ack_incident'],
          headers: { Authorization: 'Bearer pd-secret' },
          env: { PD_TOKEN: 'secret' },
          customServerNote: 'keep-me',
        },
      ],
    }

    const exported = exportAssistantBundle(input)

    // Private fields stripped at top level
    for (const key of [
      'ownerUserId',
      'deviceId',
      'credentials',
      'tokens',
      'apiKey',
      'secret',
      'headers',
      'env',
    ]) {
      expect(key in exported).toBe(false)
    }

    // Private fields stripped nested inside objects and mcpServers
    const exportedCustom = exported.customMeta as Record<string, unknown>
    expect(exportedCustom.team).toBe('platform')
    expect(exportedCustom.nestedFlag).toBe(true)
    expect('apiKey' in exportedCustom).toBe(false)

    const exportedServer = exported.mcpServers?.[0] as Record<string, unknown>
    expect(exportedServer.name).toBe('pagerduty')
    expect(exportedServer.customServerNote).toBe('keep-me')
    expect('headers' in exportedServer).toBe(false)
    expect('env' in exportedServer).toBe(false)

    // Original input is not mutated
    expect(input.ownerUserId).toBe('user-123')
    expect((input.mcpServers?.[0] as Record<string, unknown>).headers).toBeDefined()
    expect(exported.version).toBe(ASSISTANT_BUNDLE_VERSION)
  })

  it('never includes humanNotes in buildAssistantPromptBlock', () => {
    const bundle: AssistantBundle = {
      version: 1,
      name: 'Release Helper',
      instructions: 'Draft concise release notes from merged PRs.',
      humanNotes: 'DO_NOT_LEAK_TO_MODEL internal payroll context',
      skills: ['changelog'],
      mcpServers: [{ name: 'github', tools: ['list_prs'] }],
    }

    const prompt = buildAssistantPromptBlock(bundle)
    expect(prompt).toContain('Assistant: Release Helper')
    expect(prompt).toContain('Draft concise release notes from merged PRs.')
    expect(prompt).toContain('Skills: changelog')
    expect(prompt).toContain('MCP servers: github')
    expect(prompt).not.toContain('DO_NOT_LEAK_TO_MODEL')
    expect(prompt).not.toContain('humanNotes')
    expect(buildAssistantPromptBlock({ name: '   ', instructions: '' })).toBe('')
  })

  it('returns review-gate preview with exact prompt, tools/MCP servers, warnings, and unknown fields', () => {
    const raw = JSON.stringify({
      version: 2,
      name: 'SQL Reviewer',
      instructions: 'Review queries for missing indexes.',
      humanNotes: 'SECRET_HUMAN_NOTE_NEVER_IN_PROMPT',
      apiKey: 'sk-should-be-stripped',
      skills: ['postgres-explain'],
      futureVendorField: { enabled: true },
      mcpServers: [
        {
          name: 'local-db',
          type: 'local',
          command: ['npx', 'mcp-postgres'],
          tools: ['explain_query', 'list_tables'],
          env: { PGPASSWORD: 'secret' },
        },
        {
          name: 'docs',
          type: 'remote',
          url: 'https://docs.example.com/mcp',
          tools: ['list_tables', 'search_docs'],
        },
      ],
    })

    const preview = previewAssistantImport(raw)
    expect(preview.ok).toBe(true)
    expect(preview.instructions).toBe('Review queries for missing indexes.')
    expect(preview.systemPrompt).toContain('Review queries for missing indexes.')
    expect(preview.systemPrompt).not.toContain('SECRET_HUMAN_NOTE_NEVER_IN_PROMPT')
    expect(preview.tools).toEqual(['explain_query', 'list_tables', 'search_docs'])
    expect(preview.skills).toEqual(['postgres-explain'])
    expect(preview.unknownFields).toEqual(['futureVendorField'])
    expect(preview.strippedPrivateFields).toContain('apiKey')
    expect(preview.strippedPrivateFields).toContain('mcpServers[0].env')

    const warningCodes = preview.warnings.map((w) => w.code)
    expect(warningCodes).toContain('private-field-stripped')
    expect(warningCodes).toContain('unknown-version')
    expect(warningCodes).toContain('human-notes-present')
    expect(warningCodes).toContain('local-execution')
    expect(warningCodes).toContain('mcp-server-attached')
    expect(warningCodes).toContain('skills-attached')
    expect(warningCodes).toContain('unknown-field')

    // Unknown non-private field preserved on round-trip bundle
    expect(preview.bundle?.futureVendorField).toEqual({ enabled: true })
    expect('apiKey' in (preview.bundle ?? {})).toBe(false)
    expect('env' in (preview.bundle?.mcpServers?.[0] ?? {})).toBe(false)
  })

  it('rejects malformed or incomplete assistant import JSON', () => {
    expect(previewAssistantImport('{bad json').ok).toBe(false)
    expect(previewAssistantImport('[]').ok).toBe(false)
    expect(previewAssistantImport(JSON.stringify({ instructions: 'hi' })).ok).toBe(false)
    expect(previewAssistantImport(JSON.stringify({ name: 'ok' })).ok).toBe(false)
  })
})

describe('Slice 47: chat ergonomics helpers', () => {
  const sampleQueue = [
    { id: 'q1', text: 'first' },
    { id: 'q2', text: 'second' },
    { id: 'q3', text: 'third' },
  ]

  it('reorders queued prompts purely with bounds checking', () => {
    expect(reorderQueuedPrompts(sampleQueue, 0, 2).map((q) => q.id)).toEqual(['q2', 'q3', 'q1'])
    expect(reorderQueuedPrompts(sampleQueue, 2, 0).map((q) => q.id)).toEqual(['q3', 'q1', 'q2'])
    expect(reorderQueuedPrompts(sampleQueue, 1, 1).map((q) => q.id)).toEqual(['q1', 'q2', 'q3'])
    expect(reorderQueuedPrompts(sampleQueue, -1, 1).map((q) => q.id)).toEqual(['q1', 'q2', 'q3'])
    expect(reorderQueuedPrompts(sampleQueue, 0, 99).map((q) => q.id)).toEqual(['q1', 'q2', 'q3'])
    expect(reorderQueuedPrompts(sampleQueue, 0.5, 1).map((q) => q.id)).toEqual(['q1', 'q2', 'q3'])
    expect(sampleQueue.map((q) => q.id)).toEqual(['q1', 'q2', 'q3'])
  })

  it('edits queued prompts purely and ignores unknown ids or blank text', () => {
    const edited = editQueuedPrompt(sampleQueue, 'q2', 'updated second')
    expect(edited[1]?.text).toBe('updated second')
    expect(sampleQueue[1]?.text).toBe('second')

    expect(editQueuedPrompt(sampleQueue, 'missing', 'nope')).toEqual(sampleQueue)
    expect(editQueuedPrompt(sampleQueue, 'q2', '   ')).toEqual(sampleQueue)
  })

  it('drops queued prompts purely', () => {
    expect(dropQueuedPrompt(sampleQueue, 'q2').map((q) => q.id)).toEqual(['q1', 'q3'])
    expect(dropQueuedPrompt(sampleQueue, 'missing').map((q) => q.id)).toEqual(['q1', 'q2', 'q3'])
    expect(sampleQueue.map((q) => q.id)).toEqual(['q1', 'q2', 'q3'])
  })

  it('escapes XSS payloads strictly in HTML conversation export', () => {
    const html = renderConversationHtmlExport('<script>alert("title")</script> & More', [
      {
        role: 'user" onclick="alert(1)',
        toolName: '<svg onload=alert(2)>',
        createdAt: '2026-12-19T12:00:00Z',
        content: '<img src=x onerror="alert(\'xss\')"> & <script>evil()</script>',
      },
    ])

    expect(html).toContain('Content-Security-Policy')
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<img src=x')
    expect(html).not.toContain('<svg onload=')
    expect(html).not.toContain('onclick="alert(1)"')

    expect(html).toContain('&lt;script&gt;alert(&quot;title&quot;)&lt;/script&gt; &amp; More')
    expect(html).toContain('data-role="user&quot; onclick=&quot;alert(1)"')
    expect(html).toContain('&lt;svg onload=alert(2)&gt;')
    expect(html).toContain(
      '&lt;img src=x onerror=&quot;alert(&#39;xss&#39;)&quot;&gt; &amp; &lt;script&gt;evil()&lt;/script&gt;',
    )
  })
})
