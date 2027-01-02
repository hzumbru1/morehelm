import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const read = (rel: string) => readFileSync(resolve(import.meta.dirname, '..', 'apps/desktop/src-tauri', rel), 'utf8')

describe('macOS permission onboarding', () => {
  it('is reached from the tray and menu only, not from web pages', () => {
    // A page that can call these can raise system prompts and read a home-folder path.
    for (const file of ['src/local_agent.rs', 'capabilities/default.json', 'build.rs']) {
      assert.doesNotMatch(read(file), /macos[-_]permission/i, file)
    }
  })
})
