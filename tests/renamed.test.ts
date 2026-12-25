import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

// The only places that still have to know the old name.
const ALLOWED = [
  'README.md',
  'apps/server/src/legacy-env.ts',
  'apps/server/src/legacy-names.ts',
  'apps/server/test/legacy-names.test.ts',
  'apps/web/index.html',
  'docs/renamed-from-overseeker.md',
  'packages/shared/src/artifacts.ts',
  'scripts/docker-update.sh',
  'scripts/install/install.ps1',
  'scripts/install/install.sh',
  'tests/renamed.test.ts',
]

test('the old name appears only where something stored under it is read', () => {
  const files = execFileSync('git', ['grep', '-ilI', '--untracked', 'overseeker'], { cwd: root, encoding: 'utf8' })
    .trim()
    .split('\n')
  assert.deepEqual(files.sort(), ALLOWED)
})
