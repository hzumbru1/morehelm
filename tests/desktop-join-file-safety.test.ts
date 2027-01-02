import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const read = (rel: string) => readFileSync(resolve(import.meta.dirname, '..', rel), 'utf8')
const SRC = 'apps/desktop/src-tauri/src'

// A join file decides which hub can run commands on this computer.
describe('desktop join file', () => {
  it('changes the app hub only after the person confirmed', () => {
    const joinFile = read(`${SRC}/join_file.rs`)
    assert.doesNotMatch(joinFile, /save_config|grant_hub_local_agent_capability/)
    const installer = read(`${SRC}/installer.rs`)
    const confirmed = installer.indexOf('if !confirmed {')
    assert.ok(confirmed > 0)
    assert.ok(installer.indexOf('adopt_hub(&app, &hub)') > installer.indexOf('launch_macos_installer(\n                &app'), 'hub is adopted after the installer starts')
  })

  it('is offered to the local setup page only, never to a hub page', () => {
    assert.doesNotMatch(read(`${SRC}/local_agent.rs`), /join-file/)
    assert.match(read(`${SRC}/join_file.rs`), /assert_local_page/)
  })

  it('is never picked up without being chosen', () => {
    for (const file of [`${SRC}/join_file.rs`, `${SRC}/main.rs`, `${SRC}/../build.rs`, 'apps/desktop/src/setup.js']) {
      assert.doesNotMatch(read(file), /detect_join_file|candidate_join_file_paths/, file)
    }
  })

  it('limits agents to a folder unless whole-computer access is ticked', () => {
    assert.match(read('apps/desktop/src/setup.js'), /sandboxMode: \$\('join-file-whole'\)\.checked \? 'none' : 'workspace'/)
    assert.match(read('apps/desktop/src/setup.html'), /<input id="join-file-whole" type="checkbox" \/>/)
  })

  it('opens its file picker off the main thread', () => {
    assert.match(read(`${SRC}/join_file.rs`), /pub async fn pick_join_file/)
  })
})
