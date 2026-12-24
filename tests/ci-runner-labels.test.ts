import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const workflowsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows')

// GitHub cancels jobs that ask for a retired image, which silently skips the release page.
const RETIRED = /\b(?:macos-1[1-4]|ubuntu-(?:18|20)\.04|windows-2019)\b/

test('workflows do not use retired GitHub-hosted runner images', () => {
  const hits = readdirSync(workflowsDir)
    .filter((name) => /\.ya?ml$/.test(name))
    .flatMap((name) =>
      readFileSync(join(workflowsDir, name), 'utf8')
        .split('\n')
        .map((line, i) => ({ where: `${name}:${i + 1}`, code: line.replace(/(^|\s)#.*$/, '') }))
        .filter(({ code }) => RETIRED.test(code))
        .map(({ where, code }) => `${where} ${code.trim()}`),
    )
  assert.deepEqual(hits, [])
})
