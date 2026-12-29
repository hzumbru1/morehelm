import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const UPDATE_SH = fileURLToPath(new URL('../scripts/update/update.sh', import.meta.url))
const INSTALL_SH = fileURLToPath(new URL('../scripts/install/install.sh', import.meta.url))
const AGENTS_PS1 = fileURLToPath(new URL('../scripts/install/agents.ps1', import.meta.url))

/** Runs install.sh's agent setup with a stand-in npm and only the CLIs named. */
function setup(dir: string, clis: string[], { env = '', flags = '' } = {}) {
  const bin = join(dir, 'bin')
  const prefix = join(dir, 'pre fix')
  rmSync(bin, { recursive: true, force: true })
  mkdirSync(bin, { recursive: true })
  mkdirSync(join(prefix, 'etc'), { recursive: true })
  const envFile = join(prefix, 'etc', 'open-terminal.env')
  if (env) writeFileSync(envFile, env)
  const program = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  for (const cli of clis) program(cli, 'exit 0')
  // `npm install --prefix DIR … @scope/name@version` leaves that package there.
  program(
    'npm',
    `echo "$@" >> "${join(dir, 'npm.log')}"
for last; do :; done
dir="$3/node_modules/\${last%@*}"
mkdir -p "$dir/dist"
printf '{"version":"%s"}' "\${last##*@}" > "$dir/package.json"`,
  )
  const script = `source "$1"
# Only the stand-ins: the test machine may have the real programs.
find_cli() { [ -x "${bin}/$1" ] && printf '%s' "${bin}/$1" || true; }
PREFIX="${prefix}"; OT_ENV_FILE="${envFile}"; TMP_DIR="${dir}"; DRY_RUN=0; ${flags}
NODE_BIN="${process.execPath}"; NPM_BIN="${bin}/npm"
setup_agents
write_agent_env
`
  const res = spawnSync('bash', ['-c', script, 'bash', INSTALL_SH], { encoding: 'utf8' })
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
  const read = (key: string) =>
    existsSync(envFile)
      ? spawnSync('bash', ['-c', `. "${envFile}"; printf %s "\${${key}-unset}"`], { encoding: 'utf8' }).stdout
      : 'unset'
  const log = existsSync(join(dir, 'npm.log')) ? readFileSync(join(dir, 'npm.log'), 'utf8') : ''
  return { read, log, bin, prefix }
}

const agentsOf = (raw: string) => JSON.parse(raw) as Record<string, { name: string; command: string }>

test('install.sh sets up only the agents whose own program is there', { skip: process.platform === 'win32' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'morehelm-agents-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const none = setup(dir, [])
  assert.equal(none.read('OPEN_TERMINAL_ACP_AGENTS'), 'unset')
  assert.equal(none.log, '')

  const claude = setup(dir, ['claude'])
  const agents = agentsOf(claude.read('OPEN_TERMINAL_ACP_AGENTS'))
  assert.deepEqual(Object.keys(agents), ['claude'])
  assert.equal(agents.claude!.name, 'Claude')
  assert.match(agents.claude!.command, /^".+node[^"]*" ".*pre fix\/agents\/claude\/node_modules\/@agentclientprotocol\/claude-agent-acp\/dist\/index\.js"$/)
  // The adapter runs the person's own program, so its bundled copy is left out.
  assert.equal(claude.read('CLAUDE_CODE_EXECUTABLE'), join(claude.bin, 'claude'))
  assert.match(claude.log, /--omit=optional .*@agentclientprotocol\/claude-agent-acp@0\.120\.1/)
  assert.doesNotMatch(claude.log, /codex/)
})

test('install.sh keeps other agents, installs once, and drops one whose program went', { skip: process.platform === 'win32' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'morehelm-agents-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const mine = `OPEN_TERMINAL_ACP_AGENTS='{"mine":{"name":"Mine","command":"mine-acp"}}'\n`

  const both = setup(dir, ['claude', 'codex'], { env: mine })
  assert.deepEqual(Object.keys(agentsOf(both.read('OPEN_TERMINAL_ACP_AGENTS'))).sort(), ['claude', 'codex', 'mine'])
  assert.match(both.log, /@agentclientprotocol\/codex-acp@2\.18\.0/)

  rmSync(join(dir, 'npm.log'))
  const later = setup(dir, ['codex'])
  assert.equal(later.log, '')
  assert.deepEqual(Object.keys(agentsOf(later.read('OPEN_TERMINAL_ACP_AGENTS'))).sort(), ['codex', 'mine'])
})

test('Codex is installed without its program only when asked for', { skip: process.platform === 'win32' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'morehelm-agents-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const asked = setup(dir, [], { flags: 'WITH_CODEX=1' })
  assert.deepEqual(Object.keys(agentsOf(asked.read('OPEN_TERMINAL_ACP_AGENTS'))), ['codex'])
  // A later run without the flag keeps it.
  mkdirSync(join(asked.prefix, 'agents', 'codex'), { recursive: true })
  assert.deepEqual(Object.keys(agentsOf(setup(dir, []).read('OPEN_TERMINAL_ACP_AGENTS'))), ['codex'])
})

test('Gemini CLI is registered directly with --acp when present, and installed via --with-gemini when requested', { skip: process.platform === 'win32' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'morehelm-agents-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const mine = `OPEN_TERMINAL_ACP_AGENTS='{"mine":{"name":"Mine","command":"mine-acp"}}'\n`

  // Native CLI on PATH: zero npm install, registered directly with --acp.
  const native = setup(dir, ['gemini'], { env: mine })
  const nativeAgents = agentsOf(native.read('OPEN_TERMINAL_ACP_AGENTS'))
  assert.deepEqual(Object.keys(nativeAgents).sort(), ['gemini', 'mine'])
  assert.equal(nativeAgents.gemini!.name, 'Gemini')
  assert.equal(nativeAgents.gemini!.command, `"${join(native.bin, 'gemini')}" --acp`)
  assert.equal(native.log, '')

  // Removing gemini from PATH drops it while preserving unrelated entries.
  const dropped = setup(dir, [], { env: `OPEN_TERMINAL_ACP_AGENTS='${native.read('OPEN_TERMINAL_ACP_AGENTS')}'\n` })
  assert.deepEqual(Object.keys(agentsOf(dropped.read('OPEN_TERMINAL_ACP_AGENTS'))), ['mine'])

  // --with-gemini installs pinned @google/gemini-cli and registers node + bundle/gemini.js --acp.
  const dir2 = mkdtempSync(join(tmpdir(), 'morehelm-agents-gemini-'))
  t.after(() => rmSync(dir2, { recursive: true, force: true }))
  const asked = setup(dir2, [], { flags: 'WITH_GEMINI=1' })
  const askedAgents = agentsOf(asked.read('OPEN_TERMINAL_ACP_AGENTS'))
  assert.deepEqual(Object.keys(askedAgents), ['gemini'])
  assert.match(asked.log, /@google\/gemini-cli@0\.74\.1/)
  assert.match(
    askedAgents.gemini!.command,
    /^".+node[^"]*" ".*pre fix\/agents\/gemini\/node_modules\/@google\/gemini-cli\/bundle\/gemini\.js" --acp$/,
  )
  // A later run without the flag keeps it.
  mkdirSync(join(asked.prefix, 'agents', 'gemini'), { recursive: true })
  assert.deepEqual(Object.keys(agentsOf(setup(dir2, []).read('OPEN_TERMINAL_ACP_AGENTS'))), ['gemini'])
})

test('the Windows installer pins the same adapters', () => {
  const sh = readFileSync(INSTALL_SH, 'utf8')
  const ps1 = readFileSync(AGENTS_PS1, 'utf8')
  for (const [shName, psName] of [
    ['CLAUDE_ACP_VERSION', 'ClaudeAcpVersion'],
    ['CODEX_ACP_VERSION', 'CodexAcpVersion'],
    ['GEMINI_CLI_VERSION', 'GeminiCliVersion'],
  ]) {
    const pin = new RegExp(`^${shName}="([^"]+)"`, 'm').exec(sh)?.[1]
    assert.ok(pin, shName)
    assert.match(ps1, new RegExp(`\\$${psName} = '${pin!.replaceAll('.', '\\.')}'`))
  }
})

test('update.sh moves an existing setup to the pinned adapters', { skip: process.platform === 'win32' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'morehelm-agents-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { prefix, bin } = setup(dir, ['claude'])
  const manifest = join(prefix, 'agents/claude/node_modules/@agentclientprotocol/claude-agent-acp/package.json')
  const update = () => {
    // Just the function, with the updater's own helpers stubbed.
    const body = /^update_agents\(\) \{\n[\s\S]*?\n\}$/m.exec(readFileSync(UPDATE_SH, 'utf8'))![0]
    const script = `set -euo pipefail
warn() { echo "WARNING: $*"; }
restart_terminal_service() { echo restarted; }
APP_DIR="${ROOT}"; PREFIX="${prefix}"; NODE_BIN="${process.execPath}"; NPM_BIN="${bin}/npm"; DRY_RUN=0
${body}
update_agents`
    const res = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` } })
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
    assert.doesNotMatch(res.stdout, /WARNING/, res.stdout + res.stderr)
    return res.stdout
  }
  update()
  writeFileSync(manifest, '{"version":"0.0.1"}')
  update()
  assert.match(readFileSync(manifest, 'utf8'), /0\.120\.1/)
  assert.doesNotMatch(update(), /restarted/)
})
