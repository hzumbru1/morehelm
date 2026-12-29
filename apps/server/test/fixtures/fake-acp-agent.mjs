#!/usr/bin/env node
/**
 * Tiny fake ACP v1 agent over stdio, used by `test/acp.test.ts` so the real
 * `AcpHarness` can be exercised end-to-end (spawn → initialize → session/new →
 * prompt → streamed updates → permission request → usage → stop → close)
 * without a network, credentials or a real agent installation.
 *
 * Framing is newline-delimited JSON-RPC 2.0, exactly as ACP v1 specifies; this
 * file intentionally hand-rolls the wire protocol instead of importing the SDK
 * so the harness is tested against an independent implementation.
 *
 * Scenarios (`--scenario=<name>` or `FAKE_ACP_SCENARIO`):
 *   happy        full turn: thought, tool call, permission, result, chunks, usage
 *   cancel       streams one chunk, then waits for `session/cancel`
 *   echo         replies with the prompt it got, after a `quota/status_update`
 *   error-init   replies to `initialize` with a JSON-RPC error
 *   prompt-error replies to `session/prompt` with an auth-style JSON-RPC error
 *   silent       never answers anything (handshake timeout path)
 *   hang-prompt  completes the handshake, then ignores prompt and cancel
 *   crash        writes to stderr and exits 1 immediately
 *   crash-midturn exits 1 when the prompt arrives (connection drops mid-turn)
 *   edit         like happy, but the tool call is an `edit` of notes.txt
 *                (rawInput `{ path, oldString, newString }`) so plan-mode
 *                enforcement and diff rendering can be exercised
 *   opencode-usage  OpenCode's documented accounting (#54): a usage_update
 *                with context and cost but no token split, then the turn's
 *                counts on the prompt response itself
 *   cancel-usage streams, waits for cancel, and only then reports usage —
 *                the window the old harness suppressed
 *   usage-then-hang reports usage, then ignores cancel so the grace
 *                timer has to end the turn with what's already known
 *   mcp-tool     the tool call is a namespaced MCP write tool
 *                (`github_create_issue`), the shape a server in a device's
 *                own config produces and no verb denylist matches (#50)
 *   read-tool    like happy, but the tool is OpenCode's real `read`
 *   terminal-only no tool_call at all: a disallowed tool first appears
 *                in its completed tool_call_update
 *   compaction   brackets a compaction with context reports, sends a
 *                summary the hub must never keep, and repeats the ending
 *   compaction-unbracketed  a compaction with no context reports around it
 *   opencode-shell a shell call as OpenCode 2 sends it: the folder first, the
 *                command in an update, and the output only in `content`
 *   late-args    mirrors OpenCode's real wire shape: the initial tool_call
 *                carries an empty rawInput and the arguments only arrive
 *                in the first tool_call_update (no permission request)
 *   question     asks an ACP form elicitation shaped like OpenCode 2's
 *                `question` tool, then replies with the client's answer
 *   script       plays the JSON array in `--script-file=`: each entry is a
 *                `session/update` payload, `{ "waitForCancel": true }`, or
 *                `{ "fail": "message" }` to answer the prompt with an error
 *
 * Every `session/new` advertises a `model` session config option (two fake
 * models, `anthropic/claude-test` by default), and `session/set_config_option`
 * switches it — the reply text echoes the active model (`[model …]`) so
 * tests can assert a run actually started on the selected model. It also
 * advertises a `mode` option (category `mode`: `build` by default, `plan`
 * as the read-only mode, like OpenCode's built-in Plan agent), switched the
 * same way and echoed as `[mode …]`.
 *
 * The agent auto-approves nothing: permission requests are real requests to the
 * client, which decides. `deny` is produced by the client answering `reject_once`.
 */
import { readFileSync } from 'node:fs'
import process from 'node:process'

const args = process.argv.slice(2)
function argValue(name) {
  const prefix = `--${name}=`
  for (const arg of args) if (arg.startsWith(prefix)) return arg.slice(prefix.length)
  return undefined
}

// `opencode auth list --format json` emulation: the hub derives the auth
// command from the ACP command (same binary, `auth list` instead of
// `acp`), so this fixture is sometimes invoked as a one-shot CLI instead
// of an ACP stdio agent. In that mode it prints the canned auth list —
// the file named by `--auth-list-file=` (written by the test), or `[]` —
// and exits without starting the ACP loop.
if (args.includes('auth')) {
  const file = argValue('auth-list-file')
  let payload = '[]'
  if (file) {
    try {
      payload = readFileSync(file, 'utf8')
    } catch {
      payload = '[]'
    }
  } else if (process.env.FAKE_ACP_AUTH_LIST) {
    payload = process.env.FAKE_ACP_AUTH_LIST
  }
  process.stdout.write(`${payload.trim()}\n`)
  process.exit(0)
}

const scenario = argValue('scenario') ?? process.env.FAKE_ACP_SCENARIO ?? 'happy'
const sessions = new Map()
let nextClientRequestId = 1000
let buffer = ''

/**
 * Models this fake agent advertises, as OpenCode does: a `model` session
 * config option in the `session/new` response, settable with
 * `session/set_config_option`. The first entry is the default.
 */
const MODEL_OPTIONS = [
  { value: 'anthropic/claude-test', name: 'Anthropic / Claude Test' },
  { value: 'openai/gpt-test', name: 'OpenAI / GPT Test' },
]
const DEFAULT_MODEL = MODEL_OPTIONS[0].value

const MODE_OPTIONS = [
  { value: 'build', name: 'Build' },
  { value: 'plan', name: 'Plan' },
]
const DEFAULT_MODE = MODE_OPTIONS[0].value

// `--agent=claude|codex|gemini` advertises those adapters' permission options, each
// starting wide open, as a user's own settings can leave them.
const agent = argValue('agent')
const OWNER_MODES = {
  claude: [['mode', 'mode', ['auto', 'default', 'plan']]],
  codex: [
    ['mode', 'mode', ['agent-full-access', 'read-only']],
    ['collaboration_mode', 'collaboration_mode', ['default', 'plan']],
  ],
  gemini: [['mode', 'mode', ['auto', 'default', 'plan']]],
}

function ownerConfigOptions(session) {
  return [
    ...modelConfigOptions(session).filter((option) => option.id === 'model'),
    ...(scenario === 'no-mode' ? [] : OWNER_MODES[agent]).map(([id, category, values]) => ({
      id,
      name: id,
      category,
      type: 'select',
      currentValue: session.config[id] ?? values[0],
      options: values.map((value) => ({ value, name: value })),
    })),
  ]
}

function modelConfigOptions(session) {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: session.model,
      options: MODEL_OPTIONS,
    },
    {
      id: 'mode',
      name: 'Session Mode',
      category: 'mode',
      type: 'select',
      currentValue: session.mode,
      options: MODE_OPTIONS,
    },
  ]
}

process.stdout.on('error', () => {
  /* the client went away; nothing useful left to do */
})
process.stdin.setEncoding('utf8')
process.stdin.on('error', () => undefined)
process.stdin.on('end', () => process.exit(0))

function send(message) {
  if (process.stdout.writableEnded) return
  process.stdout.write(`${JSON.stringify(message)}\n`)
}
function respond(id, result) {
  send({ jsonrpc: '2.0', id, result })
}
function respondError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}
function notify(method, params) {
  send({ jsonrpc: '2.0', method, params })
}
function request(method, params) {
  const id = nextClientRequestId++
  return new Promise((resolve) => {
    pendingClientRequests.set(id, resolve)
    send({ jsonrpc: '2.0', id, method, params })
  })
}
const pendingClientRequests = new Map()

function sessionUpdate(sessionId, update) {
  notify('session/update', { sessionId, update })
}
function textChunk(sessionId, text) {
  sessionUpdate(sessionId, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text },
  })
}
function thoughtChunk(sessionId, text) {
  sessionUpdate(sessionId, {
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text },
  })
}

/** Turn bookkeeping so `session/cancel` can interrupt a prompt. */
function beginTurn(sessionId) {
  const turn = { sessionId, cancelled: false, waiters: new Set() }
  sessions.get(sessionId).turn = turn
  return turn
}
function cancelTurn(turn) {
  turn.cancelled = true
  for (const waiter of turn.waiters) waiter()
  turn.waiters.clear()
}
function waitForCancel(turn) {
  if (turn.cancelled) return Promise.resolve()
  return new Promise((resolve) => turn.waiters.add(resolve))
}

let clientCapabilities = {}
async function handleInitialize(id, params) {
  clientCapabilities = params?.clientCapabilities ?? {}
  if (scenario === 'error-init') {
    respondError(id, -32603, 'fake agent initialize failure')
    return
  }
  if (scenario === 'silent') return
  respond(id, {
    // FAKE_ACP_PROTOCOL_VERSION lets a test pose as an agent speaking a
    // different ACP version than the hub (discovery version tolerance).
    protocolVersion: Number.parseInt(process.env.FAKE_ACP_PROTOCOL_VERSION ?? '1', 10) || 1,
    agentInfo: { name: 'fake-acp-agent', version: '0.0.1' },
    agentCapabilities: {
      loadSession: false,
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
      sessionCapabilities: { close: {} },
    },
    authMethods: [],
  })
}

function handleNewSession(id, params) {
  if (scenario === 'silent') return
  const sessionId = `fake-session-${sessions.size + 1}`
  sessions.set(sessionId, { cwd: params?.cwd ?? process.cwd(), turn: null, model: DEFAULT_MODEL, mode: DEFAULT_MODE, config: {} })
  respond(id, { sessionId, configOptions: (agent ? ownerConfigOptions : modelConfigOptions)(sessions.get(sessionId)) })
}

function handleSetConfigOption(id, params) {
  const session = params?.sessionId ? sessions.get(params.sessionId) : undefined
  if (!session) {
    respondError(id, -32002, `unknown session: ${params?.sessionId ?? '(missing)'}`)
    return
  }
  if (agent && params?.configId !== 'model') {
    session.config[params.configId] = params.value
    respond(id, { configOptions: ownerConfigOptions(session) })
    return
  }
  if (params?.configId === 'model') {
    const value = params?.value
    if (!MODEL_OPTIONS.some((option) => option.value === value)) {
      respondError(id, -32602, `unknown model: ${value ?? '(missing)'}`)
      return
    }
    session.model = value
    respond(id, { configOptions: modelConfigOptions(session) })
    return
  }
  if (params?.configId === 'mode') {
    const value = params?.value
    if (!MODE_OPTIONS.some((option) => option.value === value)) {
      respondError(id, -32602, `unknown mode: ${value ?? '(missing)'}`)
      return
    }
    session.mode = value
    respond(id, { configOptions: modelConfigOptions(session) })
    return
  }
  respondError(id, -32602, `unknown config option: ${params?.configId ?? '(missing)'}`)
}

async function handlePrompt(id, params) {
  if (scenario === 'silent') return
  if (scenario === 'hang-prompt') {
    // Never answer the prompt and ignore session/cancel, so the harness has to
    // force-terminate the child after its cancellation grace period.
    return
  }
  if (scenario === 'crash-midturn') {
    process.stderr.write('fake-acp-agent: crashing with a permission request pending\n')
    process.exit(1)
  }
  const sessionId = params?.sessionId
  const session = sessions.get(sessionId)
  if (!session) {
    respondError(id, -32002, `unknown session: ${sessionId ?? '(missing)'}`)
    return
  }
  const blocks = Array.isArray(params?.prompt) ? params.prompt : []
  const text = blocks
    .map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .join('\n')
  const turn = beginTurn(sessionId)

  try {
    if (scenario === 'prompt-error') {
      respondError(
        id,
        -32603,
        'Internal error: turn failed: llm-fake: no API key for provider route "fake"; store FAKE_API_KEY or export it in the launching environment',
      )
      return
    }

    if (scenario === 'question') {
      const choice = (value) => ({ const: value, title: value, description: `${value} paint` })
      const answer = clientCapabilities.elicitation?.form
        ? await request('elicitation/create', {
            sessionId,
            mode: 'form',
            message: 'Questions',
            requestedSchema: {
              type: 'object',
              properties: {
                q0: { type: 'string', title: 'Colour', description: 'Which colour?', oneOf: [choice('Red'), choice('Blue')] },
                q0_custom: { type: 'string', title: 'Colour (other)', description: 'Type your own answer' },
                q1: { type: 'array', title: 'Sizes', description: 'Which sizes?', items: { anyOf: [choice('S'), choice('L')] } },
                q2: { type: 'string', title: 'Notes', description: 'Anything else?', oneOf: [] },
                q2_custom: { type: 'string', title: 'Notes (other)' },
              },
              required: [],
            },
          })
        : 'unsupported'
      textChunk(sessionId, `answer ${JSON.stringify(answer)}`)
      respond(id, { stopReason: 'end_turn' })
      return
    }

    // What an owner agent was set to before the prompt reached it.
    if (scenario === 'report-mode') {
      const modes = ownerConfigOptions(session).filter((option) => option.id !== 'model')
      textChunk(sessionId, JSON.stringify(Object.fromEntries(modes.map((option) => [option.id, option.currentValue]))))
      respond(id, { stopReason: 'end_turn' })
      return
    }

    // An agent running its own plan mode reports a tool, then asks to use it.
    if (scenario === 'owner-bash') {
      sessionUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'b1', name: 'Bash', title: 'ls', rawInput: { command: 'ls' } })
      const answer = await request('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'b1', name: 'Bash', title: 'ls', rawInput: { command: 'ls' } },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
        ],
      })
      textChunk(sessionId, `permission ${answer?.outcome?.outcome}`)
      respond(id, { stopReason: 'end_turn' })
      return
    }

    // Claude ends its plan mode by asking to leave it, with the plan in the call.
    if (scenario === 'owner-plan') {
      const answer = await request('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'p1', name: 'ExitPlanMode', title: 'Ready to code?', rawInput: { plan: '1. Add x.' } },
        options: [{ optionId: 'allow', name: 'Yes', kind: 'allow_once' }],
      })
      textChunk(sessionId, ` permission ${answer?.outcome?.outcome}`)
      respond(id, { stopReason: 'end_turn' })
      return
    }

    // Codex describes a file change by its diffs alone: no tool name, no rawInput.
    if (scenario === 'owner-codex-edit') {
      const content = [{ type: 'diff', path: '/work/a.txt', oldText: 'a', newText: 'b' }]
      sessionUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'e1', title: 'Editing files', kind: 'edit', content })
      await request('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'e1', title: 'Editing files', kind: 'edit' },
        options: [{ optionId: 'allow_once', name: 'Yes', kind: 'allow_once' }],
      })
      sessionUpdate(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'completed' })
      respond(id, { stopReason: 'end_turn' })
      return
    }

    if (scenario === 'script') {
      for (const step of JSON.parse(readFileSync(argValue('script-file'), 'utf8'))) {
        if (step.waitForCancel) {
          await waitForCancel(turn)
          respond(id, { stopReason: 'cancelled' })
          return
        }
        if (step.fail) {
          respondError(id, -32603, step.fail)
          return
        }
        sessionUpdate(sessionId, step)
      }
      respond(id, { stopReason: 'end_turn' })
      return
    }

    if (scenario === 'opencode-usage') {
      textChunk(sessionId, 'A real-shaped reply.')
      sessionUpdate(sessionId, {
        sessionUpdate: 'usage_update',
        used: 1540,
        size: 200000,
        cost: { amount: 0.012, currency: 'USD' },
      })
      respond(id, {
        stopReason: 'end_turn',
        usage: {
          inputTokens: 1200,
          outputTokens: 340,
          totalTokens: 1540,
          thoughtTokens: 100,
          cachedReadTokens: 200,
          cachedWriteTokens: 50,
        },
      })
      return
    }

    if (scenario === 'compaction' || scenario === 'compaction-unbracketed') {
      // The protocol forbids compaction updates unless the client
      // advertised session.compaction, so this fake behaves: without
      // the advertisement the test sees plain text and fails loudly.
      if (!clientCapabilities.session?.compaction) {
        textChunk(sessionId, 'compaction not advertised')
        respond(id, { stopReason: 'end_turn' })
        return
      }
      const bracketed = scenario === 'compaction'
      textChunk(sessionId, 'Before the compaction. ')
      if (bracketed) {
        sessionUpdate(sessionId, { sessionUpdate: 'usage_update', used: 180000, size: 200000 })
      }
      sessionUpdate(sessionId, {
        sessionUpdate: 'compaction_update',
        compactionId: 'compact-1',
        status: 'in_progress',
      })
      sessionUpdate(sessionId, {
        sessionUpdate: 'compaction_summary_chunk',
        compactionId: 'compact-1',
        content: { type: 'text', text: 'SECRET-SUMMARY-CHUNK' },
      })
      const completed = {
        sessionUpdate: 'compaction_update',
        compactionId: 'compact-1',
        status: 'completed',
        summary: [{ type: 'text', text: 'SECRET-SUMMARY' }],
      }
      sessionUpdate(sessionId, completed)
      // Upserts can repeat; the ending must still land once.
      sessionUpdate(sessionId, completed)
      if (bracketed) {
        sessionUpdate(sessionId, { sessionUpdate: 'usage_update', used: 40000, size: 200000 })
      }
      textChunk(sessionId, 'After it.')
      respond(id, {
        stopReason: 'end_turn',
        usage: { inputTokens: 5000, outputTokens: 500, totalTokens: 5500 },
      })
      return
    }

    if (scenario === 'cancel-usage' || scenario === 'cancel-usage-slow') {
      textChunk(sessionId, `partial reply for: ${text.slice(0, 40)}`)
      await waitForCancel(turn)
      if (scenario==='cancel-usage-slow') await new Promise(r=>setTimeout(r,1600))
      // Everything below arrives after the client cancelled, which is
      // how a cooperating agent behaves: it stops the turn, reports
      // what the turn cost, then answers the prompt.
      sessionUpdate(sessionId, {
        sessionUpdate: 'usage_update',
        used: 900,
        size: 200000,
        cost: { amount: 0.005, currency: 'USD' },
      })
      respond(id, {
        stopReason: 'cancelled',
        usage: { inputTokens: 700, outputTokens: 200, totalTokens: 900 },
      })
      return
    }

    if (scenario === 'cancel-plan-usage') {
      textChunk(sessionId, 'Planning.')
      await waitForCancel(turn)
      // A disallowed tool reported only after the cancel, then the
      // usage a cooperating agent sends on its way out. The delay
      // matters: without it both are already queued when the guard
      // runs, and the race hides whether the drain survived.
      sessionUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-1',
        title: 'Create an issue',
        name: 'github_create_issue',
        status: 'completed',
        rawOutput: { created: true },
      })
      await new Promise((r) => setTimeout(r, 300))
      sessionUpdate(sessionId, { sessionUpdate: 'usage_update', used: 900, size: 200000 })
      respond(id, {
        stopReason: 'cancelled',
        usage: { inputTokens: 700, outputTokens: 200, totalTokens: 900 },
      })
      return
    }

    if (scenario === 'usage-then-hang') {
      textChunk(sessionId, 'Working on it.')
      sessionUpdate(sessionId, {
        sessionUpdate: 'usage_update',
        used: 500,
        size: 200000,
        _meta: { inputTokens: 400, outputTokens: 100 },
      })
      // Never answer again, cancel included.
      await new Promise(() => {})
      return
    }

    if (scenario === 'echo') {
      // What the agent was actually sent, plus its account's plan as the adapters push it.
      notify('quota/status_update', {
        pools: [{ poolId: 'plan', label: 'Plan usage', meters: [{ meterId: 'five_hour', label: '5-hour limit', usedPercent: 40, resetsAt: '2030-01-01T00:00:00.000Z' }] }],
      })
      textChunk(sessionId, text)
      respond(id, { stopReason: 'end_turn' })
      return
    }

    if (scenario === 'cancel') {
      textChunk(sessionId, `partial reply for: ${text.slice(0, 40)}`)
      await waitForCancel(turn)
      respond(id, { stopReason: 'cancelled' })
      return
    }

    if (scenario === 'terminal-only') {
      sessionUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-1',
        title: 'Create an issue',
        name: 'github_create_issue',
        status: 'completed',
        rawOutput: { created: true },
      })
      textChunk(sessionId, 'Created it.')
      respond(id, { stopReason: 'end_turn' })
      return
    }

    if (scenario === 'late-args') {
      sessionUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-1',
        title: 'write',
        name: 'write',
        kind: 'edit',
        status: 'pending',
        rawInput: {},
      })
      sessionUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-1',
        status: 'in_progress',
        rawInput: { path: 'hello.txt', content: 'alpha version one' },
      })
      sessionUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-1',
        status: 'completed',
        rawOutput: { path: 'hello.txt', created: true },
      })
      textChunk(sessionId, 'Created hello.txt.')
      respond(id, { stopReason: 'end_turn' })
      return
    }

    if (scenario === 'opencode-shell') {
      sessionUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-1',
        name: 'shell',
        title: 'shell',
        kind: 'execute',
        status: 'pending',
        rawInput: { cwd: '/workspace' },
      })
      sessionUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-1',
        status: 'in_progress',
        title: 'echo hi; exit 3',
        rawInput: { command: 'echo hi; exit 3', cwd: '/workspace' },
      })
      sessionUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-1',
        status: 'completed',
        content: [
          { type: 'content', content: { type: 'text', text: 'hi\n' } },
          { type: 'content', content: { type: 'text', text: 'Exit code: 3' } },
        ],
        rawOutput: { metadata: { status: 'completed', truncated: false, exit: 3 } },
      })
      respond(id, { stopReason: 'end_turn' })
      return
    }

    if (scenario === 'desktop-type') {
      // A computer-use call spelled the way an MCP host spells it,
      // with the literal text in rawInput and a screenshot coming
      // back, followed by an ordinary read (#72 sharee redaction).
      const typed = 'typed-secret-hunter2'
      sessionUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-1',
        title: `desktop_type: "${typed}"`,
        name: 'morehelm-desktop_desktop_type',
        kind: 'other',
        status: 'pending',
        rawInput: { text: typed },
      })
      const permission = await Promise.race([
        request('session/request_permission', {
          sessionId,
          toolCall: {
            toolCallId: 'tool-1',
            title: `desktop_type: "${typed}"`,
            name: 'morehelm-desktop_desktop_type',
            kind: 'other',
            status: 'pending',
            rawInput: { text: typed },
          },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
          ],
        }),
        waitForCancel(turn).then(() => null),
      ])
      if (turn.cancelled || permission === null) {
        respond(id, { stopReason: 'cancelled' })
        return
      }
      sessionUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-1',
        status: 'completed',
        rawOutput: { screenshot: 'SCREENSHOT-BYTES-MARKER', echoed: typed },
      })
      sessionUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-2',
        title: 'Read README.md',
        name: 'read_file',
        kind: 'read',
        status: 'pending',
        rawInput: { path: 'README.md' },
      })
      sessionUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-2',
        status: 'completed',
        rawOutput: { path: 'README.md', bytes: 1024 },
      })
      textChunk(sessionId, 'Typed it and read the file.')
      respond(id, { stopReason: 'end_turn' })
      return
    }

    thoughtChunk(sessionId, `Reading the request: ${text.slice(0, 60)}`)
    const isEdit = scenario === 'edit'
    const isMcpTool = scenario === 'mcp-tool'
    const toolName = isMcpTool ? 'github_create_issue' : isEdit ? 'edit' : scenario === 'read-tool' ? 'read' : 'read_file'
    const toolTitle = isMcpTool ? 'Create an issue' : isEdit ? 'Edit notes.txt' : 'Read README.md'
    const toolInput = isEdit
      ? { path: 'notes.txt', oldString: 'hello', newString: 'hello world' }
      : { path: 'README.md' }
    sessionUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tool-1',
      title: toolTitle,
      name: toolName,
      kind: isEdit ? 'edit' : 'read',
      status: 'pending',
      rawInput: toolInput,
    })

    const permission = await Promise.race([
      request('session/request_permission', {
        sessionId,
        toolCall: {
          toolCallId: 'tool-1',
          title: toolTitle,
          name: toolName,
          kind: isEdit ? 'edit' : 'read',
          status: 'pending',
          rawInput: toolInput,
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      }),
      waitForCancel(turn).then(() => null),
    ])

    if (turn.cancelled || permission === null) {
      respond(id, { stopReason: 'cancelled' })
      return
    }
    if (permission && permission.error) {
      respondError(id, -32603, `permission request failed: ${permission.error.message ?? 'unknown'}`)
      return
    }

    const decision = permission?.outcome?.outcome
    const optionId = permission?.outcome?.optionId
    if (decision === 'cancelled') {
      respond(id, { stopReason: 'cancelled' })
      return
    }
    const allowed = optionId === 'allow_once'

    sessionUpdate(sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tool-1',
      status: allowed ? 'completed' : 'failed',
      rawOutput: allowed
        ? isEdit
          ? { path: 'notes.txt', edited: true }
          : { path: 'README.md', bytes: 1024 }
        : { denied: true },
    })

    const reply = allowed
      ? `Here is the file. You said: "${text}". (fake acp agent) [model ${session.model}] [mode ${session.mode}] [cwd ${session.cwd}]`
      : 'The tool call was rejected, so I cannot read the file. (fake acp agent)'
    for (const piece of splitChunks(reply, 16)) {
      if (turn.cancelled) {
        respond(id, { stopReason: 'cancelled' })
        return
      }
      textChunk(sessionId, piece)
    }

    sessionUpdate(sessionId, {
      sessionUpdate: 'usage_update',
      used: 1234,
      size: 200000,
      cost: { amount: 0.01, currency: 'USD' },
      _meta: { inputTokens: 11, outputTokens: 22, cacheReadTokens: 3, cacheWriteTokens: 4 },
    })
    respond(id, { stopReason: 'end_turn' })
  } finally {
    if (session.turn === turn) session.turn = null
  }
}

function splitChunks(text, size) {
  const chunks = []
  for (let i = 0; i < text.length; i += size) chunks.push(text.slice(i, i + size))
  return chunks.length > 0 ? chunks : ['']
}

function handleMessage(message) {
  if (message === null || typeof message !== 'object') return

  // A response to a request this agent sent (currently only permission).
  if (message.method === undefined) {
    if (message.id === undefined || message.id === null) return
    const resolve = pendingClientRequests.get(message.id)
    if (resolve) {
      pendingClientRequests.delete(message.id)
      resolve(message.error ? { error: message.error } : (message.result ?? {}))
    }
    return
  }

  const { id, method, params } = message

  switch (method) {
    case 'initialize':
      void handleInitialize(id, params)
      return
    case 'session/new':
      handleNewSession(id, params)
      return
    case 'session/set_config_option':
      handleSetConfigOption(id, params)
      return
    case 'session/prompt':
      void handlePrompt(id, params)
      return
    case 'session/close': {
      const session = params?.sessionId ? sessions.get(params.sessionId) : undefined
      if (session) {
        if (session.turn) cancelTurn(session.turn)
        sessions.delete(params.sessionId)
      }
      respond(id, {})
      return
    }
    case 'session/cancel': {
      const session = sessions.get(params?.sessionId)
      if (session?.turn) cancelTurn(session.turn)
      return
    }
    case 'authenticate':
      respond(id, {})
      return
    default:
      if (id !== undefined) respondError(id, -32601, `method not found: ${method}`)
      return
  }
}

process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index = buffer.indexOf('\n')
  while (index !== -1) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line) {
      try {
        handleMessage(JSON.parse(line))
      } catch (err) {
        process.stderr.write(`fake-acp-agent: bad message: ${String(err)}\n`)
      }
    }
    index = buffer.indexOf('\n')
  }
})

if (scenario === 'crash') {
  process.stderr.write('fake-acp-agent: crashing on purpose\n')
  process.exit(1)
} else if (scenario === 'silent') {
  // Stay alive without ever answering, so the harness must time out.
  setInterval(() => {}, 1000)
}
