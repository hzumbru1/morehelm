/**
 * Property tests for the string seams the reconcile cluster touched
 * (#45/#47/#50/#71): the selection delta parser, the delta itself, the
 * skill opt-out filter, hub-local availability, and the plan-mode tool
 * allowlist.
 *
 * Each of these decides something a name shouldn't be able to talk its
 * way past. Example tests check the names somebody thought of; these
 * state the contract and let fast-check go looking for the name nobody
 * did — the one with a separator in it, the one that borrows the
 * desktop server's prefix, the slug that appears twice.
 */
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  applyMcpSelectionChange,
  hubLocalMcpUnavailableReason,
  isMcpServerName,
  parseMcpSelectionChange,
  type McpServerConsent,
} from '../src/mcp.js'
import { orgSkillsForDeviceSync } from '../src/org-skills.js'
import { PLAN_MODE_READ_ONLY_TOOLS, isPlanModeToolAllowed } from '../src/acp/acp.js'

const validName = fc
  .tuple(
    fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789'),
    fc.array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789-'), { maxLength: 20 }),
  )
  .map(([first, rest]) => first + rest.join(''))
const hash = fc
  .array(fc.constantFrom(...'0123456789abcdef'), { minLength: 64, maxLength: 64 })
  .map((chars) => chars.join(''))
const consent = fc.record({
  name: validName,
  targetSha256: hash,
  suspended: fc.option(fc.constant(true as const), { nil: undefined }),
})

/** One consent per name, the way storage keeps them. */
function dedupe(consents: McpServerConsent[]): McpServerConsent[] {
  const byName = new Map(consents.map((c) => [c.name, c]))
  return [...byName.values()]
}

describe('selection delta properties (#45)', () => {
  it('accepts exactly a valid name and a real boolean, and nothing else', () => {
    fc.assert(
      fc.property(validName, fc.boolean(), (name, selected) => {
        expect(parseMcpSelectionChange({ name, selected })).toEqual({ name, selected })
      }),
      { numRuns: 200 },
    )
    const junk = fc.oneof(
      fc.string(),
      fc.integer(),
      fc.constant(null),
      fc.array(fc.string()),
      fc.record({ servers: fc.array(validName) }),
      fc.record({ name: validName, selected: fc.oneof(fc.string(), fc.integer(), fc.constant(null)) }),
      fc.record({ name: fc.oneof(fc.integer(), fc.constant(null), fc.array(fc.string())), selected: fc.boolean() }),
    )
    fc.assert(
      fc.property(junk, (value) => {
        expect(parseMcpSelectionChange(value)).toBeNull()
      }),
      { numRuns: 300 },
    )
  })

  it('never repairs a string into a server name', () => {
    // Trimming or lowercasing here is how a consent ends up attached to
    // a server nobody clicked, so any string the name rule rejects has
    // to be rejected outright, however close it looks.
    fc.assert(
      fc.property(fc.string({ maxLength: 80 }), fc.boolean(), (name, selected) => {
        const parsed = parseMcpSelectionChange({ name, selected })
        if (!isMcpServerName(name)) expect(parsed).toBeNull()
        else expect(parsed).toEqual({ name, selected })
      }),
      { numRuns: 500 },
    )
  })

  it('a delta touches only its own server, tombstones included', () => {
    fc.assert(
      fc.property(
        fc.array(consent, { maxLength: 12 }),
        validName,
        fc.boolean(),
        hash,
        (raw, name, selected, targetSha256) => {
          const selection = dedupe(raw)
          const next = applyMcpSelectionChange(
            selection,
            { name, selected },
            selected ? { name, targetSha256 } : null,
          )
          // Every other entry survives byte for byte. This is the stale
          // tab rule: checking one box can't revive a server an admin
          // repointed after the tab loaded.
          for (const entry of selection) {
            if (entry.name === name) continue
            expect(next.find((c) => c.name === entry.name)).toEqual(entry)
          }
          const mine = next.filter((c) => c.name === name)
          if (selected) {
            expect(mine).toEqual([{ name, targetSha256 }])
          } else {
            expect(mine).toEqual([])
          }
          // Still one record per name, whatever went in.
          expect(new Set(next.map((c) => c.name)).size).toBe(next.length)
        },
      ),
      { numRuns: 300 },
    )
  })

  it('selecting without a resolved target selects nothing', () => {
    fc.assert(
      fc.property(fc.array(consent, { maxLength: 8 }), validName, (raw, name) => {
        const next = applyMcpSelectionChange(dedupe(raw), { name, selected: true }, null)
        expect(next.some((c) => c.name === name)).toBe(false)
      }),
      { numRuns: 200 },
    )
  })
})

describe('skill opt-out properties (#47)', () => {
  const slug = validName
  it('a device never holds a slug the member disabled', () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ slug }), { maxLength: 15 }),
        fc.array(slug, { maxLength: 15 }),
        fc.boolean(),
        (skills, disabledSlugs, enabled) => {
          const out = orgSkillsForDeviceSync(skills, { enabled, disabledSlugs })
          if (!enabled) {
            expect(out).toEqual([])
            return
          }
          const disabled = new Set(disabledSlugs)
          expect(out.every((s) => !disabled.has(s.slug))).toBe(true)
          // And nothing else goes missing: the filter removes opt-outs,
          // it doesn't quietly drop skills for other reasons.
          expect(out).toEqual(skills.filter((s) => !disabled.has(s.slug)))
        },
      ),
      { numRuns: 300 },
    )
  })
})

describe('hub-local availability properties (#71)', () => {
  it('a local server needs the exact operator opt-in, and a disabled one never runs', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('local', 'remote', 'stdio', ''),
        fc.boolean(),
        fc.option(fc.string({ maxLength: 6 }), { nil: undefined }),
        (type, enabled, flag) => {
          const env: NodeJS.ProcessEnv =
            flag === undefined ? {} : { OVERSEEKER_ALLOW_HUB_LOCAL_ORG_MCP: flag }
          const reason = hubLocalMcpUnavailableReason({ type, enabled }, env)
          if (!enabled) {
            expect(reason).toContain('disabled')
          } else if (type === 'local' && flag !== '1') {
            // Only the exact "1" counts. "true", "yes" and " 1" are how
            // a flag ends up on in a deployment nobody meant to enable.
            expect(reason).toContain('OVERSEEKER_ALLOW_HUB_LOCAL_ORG_MCP=1')
          } else {
            expect(reason).toBeNull()
          }
        },
      ),
      { numRuns: 300 },
    )
  })
})

describe('plan-mode tool allowlist properties (#50)', () => {
  it('recognizes the read-only tools and refuses everything else', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 60 }), (name) => {
        const tool = name.trim().toLowerCase()
        expect(isPlanModeToolAllowed(name)).toBe(PLAN_MODE_READ_ONLY_TOOLS.has(tool))
      }),
      { numRuns: 500 },
    )
  })

  it('a namespaced tool never inherits a built-in name', () => {
    // `github_read` isn't `read`, and neither is `read_github`. The
    // allowlist matches whole names, so no prefix or suffix a server
    // picks can borrow a built-in tool's permission.
    fc.assert(
      fc.property(
        fc.constantFrom(...PLAN_MODE_READ_ONLY_TOOLS),
        validName,
        fc.constantFrom('_', '-', '.', '/', ':'),
        fc.boolean(),
        (tool, server, sep, prefix) => {
          const namespaced = prefix ? `${server}${sep}${tool}` : `${tool}${sep}${server}`
          fc.pre(!PLAN_MODE_READ_ONLY_TOOLS.has(namespaced))
          expect(isPlanModeToolAllowed(namespaced)).toBe(false)
          expect(isPlanModeToolAllowed(namespaced, { desktopMcpAttached: true })).toBe(
            // The one exception has to name the hub's own server and one
            // of its two read tools, exactly.
            /^overseeker-desktop[_.\-/:](desktop_status|desktop_screenshot)$/.test(namespaced),
          )
        },
      ),
      { numRuns: 300 },
    )
  })

  it('the desktop exception needs the hub server attached, and only covers reading', () => {
    for (const tool of [
      'overseeker-desktop_desktop_status',
      'overseeker-desktop_desktop_screenshot',
    ]) {
      expect(isPlanModeToolAllowed(tool)).toBe(false)
      expect(isPlanModeToolAllowed(tool, { desktopMcpAttached: true })).toBe(true)
    }
    // Bare names are free for a custom tool file to claim, and so are
    // the plausible read names OpenCode doesn't actually ship.
    for (const tool of [
      'desktop_status',
      'desktop_screenshot',
      'ls',
      'search',
      'find',
      'view',
      'cat',
      'read_file',
      'list_files',
      'search_files',
      'diagnostics',
    ]) {
      expect(isPlanModeToolAllowed(tool, { desktopMcpAttached: true }), tool).toBe(false)
    }
    for (const tool of [
      'desktop_click',
      'desktop_type',
      'overseeker-desktop_desktop_click',
      'evil_desktop_screenshot',
      'overseeker-desktop2_desktop_screenshot',
      'task',
      'bash',
      'edit',
      'github_create_issue',
    ]) {
      expect(isPlanModeToolAllowed(tool, { desktopMcpAttached: true }), tool).toBe(false)
    }
  })

  it('case and surrounding space don\'t change the answer', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), fc.boolean(), (name, attached) => {
        const options = { desktopMcpAttached: attached }
        expect(isPlanModeToolAllowed(`  ${name.toUpperCase()} `, options)).toBe(
          isPlanModeToolAllowed(name, options),
        )
      }),
      { numRuns: 300 },
    )
  })
})
