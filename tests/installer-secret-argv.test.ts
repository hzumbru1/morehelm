import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const REPO = resolve(import.meta.dirname, '..')
const read = (rel: string) => readFileSync(resolve(REPO, rel), 'utf8')

const fn = (sh: string, name: string): string => {
  const start = sh.indexOf(`\n${name}() {`)
  assert.ok(start >= 0, `${name} not found`)
  return sh.slice(start, sh.indexOf('\n}', start) + 2)
}

// Command-line arguments can be read by other processes on the same computer.
describe('installers keep secrets out of command-line arguments', () => {
  it('install.sh pairing sends the code and API key in the body, not in curl argv', (t) => {
    if (process.platform === 'win32') return
    const sh = read('scripts/install/install.sh')
    const dir = mkdtempSync(join(tmpdir(), 'morehelm-argv-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    // Stands in for curl: records its arguments, and separately the body it was told to send.
    writeFileSync(
      join(dir, 'curl'),
      `#!/bin/sh\nprintf '%s\\n' "$@" >> "${dir}/argv"\nfor a in "$@"; do case "$a" in @*) cat "\${a#@}" >> "${dir}/body";; esac; done\ncat >/dev/null\n`,
    )
    chmodSync(join(dir, 'curl'), 0o755)

    for (const transport of ['direct', 'tunnel']) {
      writeFileSync(join(dir, 'argv'), '')
      writeFileSync(join(dir, 'body'), '')
      const script = [
        'set -eu',
        'log() { :; }; warn() { :; }; node_display_name() { echo test-node; }',
        'sandbox_policy_json() { echo "{}"; }; emit_cf_access_curl_config() { :; }; node_machine_id() { echo machine-secret; }',
        fn(sh, 'json_escape'),
        fn(sh, 'register_with_hub'),
        `MODE=node; DRY_RUN=0; SERVICE_WARN=0; PAIRED=0; NODE_BIN=true; CLAIM_FIELD=code; TMP_DIR='${dir}'`,
        `PAIR_HUB_URL=https://hub.example.com; DEVICE_URL=http://100.64.0.1:18080`,
        `PAIR_CODE=CODE-SECRET-1234; API_KEY=key-secret-5678; EFFECTIVE_TRANSPORT=${transport}`,
        'register_with_hub',
      ].join('\n')
      const res = spawnSync('bash', ['-c', script], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
      })
      assert.equal(res.status, 0, res.stderr)
      const argv = readFileSync(join(dir, 'argv'), 'utf8')
      const body = readFileSync(join(dir, 'body'), 'utf8')
      assert.match(argv, /api\/pair\/claim/, transport)
      assert.equal(argv.includes('CODE-SECRET-1234'), false, `${transport}: pairing code in argv`)
      assert.equal(argv.includes('key-secret-5678'), false, `${transport}: API key in argv`)
      assert.match(body, /CODE-SECRET-1234/, transport)
      if (transport === 'direct') assert.match(body, /key-secret-5678/)
    }
  })

  it('install.sh never builds a curl body from an argument string', () => {
    // Guard: a body passed as -d "$var" puts whatever it holds in argv.
    assert.doesNotMatch(read('scripts/install/install.sh'), /curl\b[^\n]*\s(-d|--data[a-z-]*)\s+"\$/)
  })

  it('install.ps1 takes the Open Terminal API key from the environment only', () => {
    const ps1 = read('scripts/install/install.ps1')
    assert.match(ps1, /if \(\$OpenTerminalApiKey -ne ''\) \{\s*throw '-OpenTerminalApiKey is not accepted/)
    assert.match(ps1, /\$env:MOREHELM_OPEN_TERMINAL_API_KEY/)
  })
})
