import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const LOCKFILES = new Set(['package-lock.json', 'apps/desktop/src-tauri/Cargo.lock'])
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.icns', '.woff', '.woff2', '.ttf', '.otf', '.pdf', '.zip',
])

const FORBIDDEN_TRACKED_FILE_RE =
  /(^|\/)(\.env(\.(?!example$).*)?|hub\.env|\.DS_Store|.*\.(pem|key|p12|pfx|crt|cer|jks|keystore|dump|sqlite3?))$/i

const NON_PLACEHOLDER_MAC_PATH_RE =
  /\/Users\/(?!demo\b|you\b|alice\b|dev\b|me\b|runner\b|vagrant\b)[A-Za-z0-9._-]{2,}/g

const NON_PLACEHOLDER_WIN_PATH_RE =
  /C:\\Users\\(?!me\b|you\b|demo\b|alice\b|dev\b|runner\b)[A-Za-z0-9._-]{2,}/gi

const REAL_HEX_TAILNET_RE = /\.tail[0-9a-f]{4,}\.ts\.net\b/gi

const TOKEN_PATTERNS: Array<[string, RegExp]> = [
  ['GitHub personal token', /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{20,})\b/g],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/g],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ['Slack token', /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g],
  ['Tailscale auth key', /\btskey-(?:auth|api|client)-[A-Za-z0-9-]{10,}\b/g],
]

const PEM_PRIVATE_KEY_RE = /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
const ALLOWED_EMAIL_DOMAIN_RE =
  /@(?:[A-Za-z0-9-]+\.)*(?:example\.(?:com|org|net)|example|test|invalid|localhost|host\.docker\.internal|users\.noreply\.github\.com)$/i

function trackedFiles(): string[] {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: REPO_ROOT, encoding: 'utf8' })
  return out.split('\0').filter(Boolean)
}

function isBinaryPath(relPath: string): boolean {
  const dot = relPath.lastIndexOf('.')
  return dot >= 0 && BINARY_EXTENSIONS.has(relPath.slice(dot).toLowerCase())
}

function textFiles(): string[] {
  return trackedFiles().filter((file) => !LOCKFILES.has(file) && !isBinaryPath(file))
}

export function scanContentForLeaks(relPath: string, content: string): string[] {
  const violations: string[] = []
  const isTestFixture = relPath.startsWith('apps/server/test/') || relPath.startsWith('tests/')

  for (const match of content.match(NON_PLACEHOLDER_MAC_PATH_RE) ?? []) {
    violations.push(`${relPath}: non-placeholder macOS user path (${match})`)
  }
  for (const match of content.match(NON_PLACEHOLDER_WIN_PATH_RE) ?? []) {
    violations.push(`${relPath}: non-placeholder Windows user path (${match})`)
  }
  for (const match of content.match(REAL_HEX_TAILNET_RE) ?? []) {
    violations.push(`${relPath}: real Tailscale hex tailnet hostname (${match})`)
  }
  for (const [label, regex] of TOKEN_PATTERNS) {
    const matches = content.match(regex)
    if (matches && matches.length > 0) {
      violations.push(`${relPath}: ${label} detected`)
    }
  }
  if (!isTestFixture && PEM_PRIVATE_KEY_RE.test(content)) {
    violations.push(`${relPath}: PEM private key header outside test fixtures`)
  }

  for (const email of content.match(EMAIL_RE) ?? []) {
    if (email === 'tray-icon@2x.png') continue
    if (!ALLOWED_EMAIL_DOMAIN_RE.test(email)) {
      violations.push(`${relPath}: non-RFC/non-noreply email address (${email})`)
    }
  }
  return violations
}

test('no sensitive secret, env, cert, key, or dump files are tracked in git', () => {
  const forbidden = trackedFiles().filter((file) => FORBIDDEN_TRACKED_FILE_RE.test(file))
  assert.deepEqual(forbidden, [], `Forbidden files tracked in git: ${forbidden.join(', ')}`)
})

test('tracked text files contain no personal paths, real hex tailnets, real emails, or raw tokens', () => {
  const violations: string[] = []
  for (const file of textFiles()) {
    if (file === 'tests/public-hygiene.test.ts') continue
    const content = readFileSync(join(REPO_ROOT, file), 'utf8')
    violations.push(...scanContentForLeaks(file, content))
  }
  assert.deepEqual(violations, [], `Public hygiene violations found:\n${violations.join('\n')}`)
})

test('scanContentForLeaks catches real leaks and accepts legitimate placeholders', () => {
  assert.equal(scanContentForLeaks('docs/sample.md', '/Users/demo/workspace /Users/you/.overseeker').length, 0)
  assert.equal(scanContentForLeaks('docs/sample.md', 'https://hub.example.ts.net ada@example.com').length, 0)
  assert.equal(scanContentForLeaks('docs/sample.md', '12345+user@users.noreply.github.com').length, 0)

  assert.ok(scanContentForLeaks('docs/sample.md', '/Users/' + 'jdoe/secrets').length > 0)
  assert.ok(scanContentForLeaks('docs/sample.md', 'C:\\Users\\' + 'jdoe\\secrets').length > 0)
  assert.ok(scanContentForLeaks('docs/sample.md', 'https://box.' + 'taila1b2c3' + '.ts.net').length > 0)
  assert.ok(scanContentForLeaks('docs/sample.md', 'person' + '@gmail.com').length > 0)
  assert.ok(scanContentForLeaks('apps/server/src/bad.ts', '-----BEGIN ' + 'RSA PRIVATE KEY-----').length > 0)
  assert.ok(scanContentForLeaks('apps/server/src/bad.ts', 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2').length > 0)
})

test('HEAD commit metadata does not leak a .local machine hostname email', () => {
  const emails = execFileSync('git', ['log', '-1', '--format=%ae%n%ce'], { cwd: REPO_ROOT, encoding: 'utf8' })
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
  assert.ok(emails.length > 0, 'HEAD commit should have author/committer emails')
  for (const email of emails) {
    assert.ok(!/\.local$/i.test(email), `HEAD commit leaks local machine email: ${email}`)
  }
})
