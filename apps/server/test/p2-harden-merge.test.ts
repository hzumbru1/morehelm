/**
 * The seams where the two Phase 2 hardening branches met.
 *
 * Neither branch could see these alone: the identity branch taught the
 * plan-mode guard to read tool updates and made a revoked MCP entry
 * block runs, while the data branch gave a cancelled prompt ten
 * seconds to report its usage and made the v42 legacy repair repeat
 * on later boots. Put together, a late tool update could cut the
 * cancel drain short, and the repeating repair could re-derive a
 * delivery flag the current code had recorded correctly.
 */
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { StreamEvent } from '@overseeker/shared'
import { AcpHarness } from '../src/acp/acp.js'
import { newId, repairLegacyRowsV42 } from '../src/db.js'
import { createTestDb } from './helpers/db.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const cmd = (s: string) => `"${process.execPath}" "${FIXTURE}" --scenario=${s}`

describe('plan mode and the cancel drain', () => {
  it('a disallowed tool reported after the cancel does not throw the usage away', async () => {
    const events: StreamEvent[] = []
    const harness = new AcpHarness({ command: cmd('cancel-plan-usage') })
    let cancelled = false
    await harness.start({ conversationId: 'c', text: 'plan it', planMode: true }, (event) => {
      events.push(event)
      if (!cancelled && event.type === 'message.delta') {
        cancelled = true
        harness.cancel()
      }
    })
    // The tool never reaches the transcript, the cancel stays silent,
    // and what the turn cost still lands before `done`.
    expect(events.some((e) => e.type === 'tool.call' || e.type === 'tool.result')).toBe(false)
    expect(events.some((e) => e.type === 'error')).toBe(false)
    const usage = events.find((e) => e.type === 'usage')
    expect(usage && 'usage' in usage ? usage.usage.inputTokens : 0).toBe(700)
    expect(events.at(-1)).toEqual({ type: 'done' })
  })
})

describe('the repeating v42 repair', () => {
  it('flags deliveries made by the marker and leaves later ones as recorded', async () => {
    const db = await createTestDb()
    try {
      const org = newId()
      const user = newId()
      const device = newId()
      const cutoff = '2026-01-01T00:00:00.000Z'
      await db.run('INSERT INTO orgs (id,name,slug,created_at) VALUES ($1,$2,$3,$4)', [
        org, 'O', `o-${org.slice(0, 8)}`, cutoff,
      ])
      await db.run('INSERT INTO users (id,email,name,password_hash,created_at) VALUES ($1,$2,$3,$4,$5)', [
        user, `${user}@x.com`, 'A', 'x', cutoff,
      ])
      await db.run(
        `INSERT INTO devices (id,org_id,owner_user_id,name,kind,status,capabilities_json,created_at)
         VALUES ($1,$2,$3,'M','open-terminal','online','[]',$4)`,
        [device, org, user, cutoff],
      )
      // One delivery from before the marker, when presence was the
      // honest answer, and one the current code recorded org-only
      // because the owner's credential isn't pinned to its target.
      for (const [name, at] of [
        ['legacy', '2025-06-01T00:00:00.000Z'],
        ['current', '2026-06-01T00:00:00.000Z'],
      ] as const) {
        await db.run(
          `INSERT INTO device_mcp_servers
             (org_id,device_id,name,type,config_sha256,has_personal_credentials,delivered_at,updated_at)
           VALUES ($1,$2,$3,'stdio','h',0,$4,$4)`,
          [org, device, name, at],
        )
        await db.run(
          `INSERT INTO user_mcp_credentials (org_id,user_id,server_name,environment_ciphertext,updated_at)
           VALUES ($1,$2,$3,'sealed',$4)`,
          [org, user, name, at],
        )
      }
      await repairLegacyRowsV42(db, new Date(), cutoff)
      const rows = await db.all<{ name: string; has_personal_credentials: number }>(
        'SELECT name, has_personal_credentials FROM device_mcp_servers ORDER BY name',
      )
      expect(rows).toEqual([
        { name: 'current', has_personal_credentials: 0 },
        { name: 'legacy', has_personal_credentials: 1 },
      ])
    } finally {
      await db.close()
    }
  })
})
