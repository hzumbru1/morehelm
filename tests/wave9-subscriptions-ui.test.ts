import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it } from 'node:test'

import { resolveBrandIconKey } from '../apps/web/src/brand-icons.ts'
import {
  SETTINGS_SEARCH_INDEX,
  filterSettingsSearch,
} from '../apps/web/src/settings-search.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..')

function readWeb(relPath: string): string {
  return readFileSync(resolve(REPO_ROOT, 'apps/web/src', relPath), 'utf8')
}

describe('Wave 9B subscription pairing search index & brand icons', () => {
  it('maps acp-gemini alongside acp-claude and acp-codex to offline brand icons', () => {
    assert.equal(resolveBrandIconKey('acp-claude'), 'claude')
    assert.equal(resolveBrandIconKey('acp-codex'), 'openai')
    assert.equal(resolveBrandIconKey('acp-gemini'), 'gemini')
    assert.equal(resolveBrandIconKey('Google Gemini'), 'gemini')
  })

  it('indexes Your subscriptions and Claude / ChatGPT / Gemini subscription entries in Settings search', () => {
    const entry = SETTINGS_SEARCH_INDEX.find((item) => item.id === 'providers-subscriptions')
    assert.ok(entry, 'providers-subscriptions search entry must exist')
    assert.equal(entry.tab, 'providers')
    assert.equal(entry.targetId, 'providers-subscriptions')
    assert.equal(entry.requiresManageMembers, true)

    const adminVisibility = {
      canManageMembers: true,
      canSeeInstance: true,
      isDesktop: false,
    }

    for (const query of [
      'Your subscriptions',
      'Claude subscription',
      'ChatGPT subscription',
      'Gemini subscription',
      'codex login',
    ]) {
      const hits = filterSettingsSearch(query, adminVisibility)
      assert.ok(
        hits.some((h) => h.targetId === 'providers-subscriptions'),
        `Query "${query}" should match providers-subscriptions`,
      )
    }

    const memberHits = filterSettingsSearch('Gemini subscription', {
      canManageMembers: false,
      canSeeInstance: false,
      isDesktop: false,
    })
    assert.equal(
      memberHits.some((h) => h.targetId === 'providers-subscriptions'),
      false,
      'providers-subscriptions should be hidden when canManageMembers is false',
    )
  })
})

describe('Wave 9B ProvidersSettings Your subscriptions card contract', () => {
  it('renders Your subscriptions card above providers-catalog with all 3 plans, status states, MeterBar, Hint, and 1-click commands', () => {
    const src = readWeb('components/ProvidersSettings.tsx')

    const subsIdx = src.indexOf('id="providers-subscriptions"')
    const catalogIdx = src.indexOf('id="providers-catalog"')
    assert.ok(subsIdx > 0, 'ProvidersSettings must render id="providers-subscriptions"')
    assert.ok(catalogIdx > 0 && subsIdx < catalogIdx, 'Your subscriptions must appear above providers-catalog')

    assert.match(src, /Your subscriptions/)
    assert.match(src, /Pro \/ Max/)
    assert.match(src, /Plus \/ Pro/)
    assert.match(src, /Google AI/)
    assert.match(src, /Uses your Claude CLI login/)
    assert.match(src, /Uses your ChatGPT CLI login/)
    assert.match(src, /Uses your Google account CLI login/)

    // Live Wave 9A contract & graceful legacy fallback
    assert.match(src, /\/agents\?includeAll=1/)
    assert.match(src, /\/plan-usage\?harness=/)
    assert.match(src, /acp-gemini/)
    assert.match(src, /MeterBar/)
    assert.match(src, /StatusDot/)
    assert.match(src, /BrandIcon/)
    assert.match(src, /Sign in needed/)
    assert.match(src, /Not set up/)
    assert.match(src, /Use in chat/)
    assert.match(src, /Check again/)
    assert.match(src, /Copy command/)

    // CLI install & login hints for all 3 subscriptions
    assert.match(src, /@google\/gemini-cli/)
    assert.match(src, /@openai\/codex/)
    assert.match(src, /@anthropic-ai\/claude-code/)
    assert.match(src, /codex login/)

    // PowerShell 5.1 regression guard: NEVER join install + sign-in with `&&`
    assert.doesNotMatch(
      src,
      /\$\{card\.installHint\}\s*&&\s*\$\{card\.signInCommand\}/,
      'ProvidersSettings must not use && separator (breaks Windows PowerShell 5.1)',
    )
    assert.match(src, /buildSubscriptionSetupCommand/)
    assert.match(
      src,
      /After signing in, re-run Connect this computer if it doesn(?:'|&apos;)t show up yet\./,
    )

    // Privacy Hint (no prose walls)
    assert.match(
      src,
      /Uses your personal sign-in on your own computer\. Never shared with other workspace members\./,
    )
  })

  it('defines responsive subscription card styles in settings-admin.css without raw hex colors', () => {
    const css = readWeb('styles/settings-admin.css')
    for (const cls of [
      '#providers-subscriptions .ui-card-actions',
      '.subscriptions-grid',
      '.subscription-card',
      '.subscription-card-head',
      '.subscription-card-actions',
      '.subscription-setup-box',
      '.subscription-cmd-code',
    ]) {
      assert.ok(css.includes(cls), `settings-admin.css must define ${cls}`)
    }
    assert.match(css, /#providers-subscriptions\s+\.ui-card-actions\s*\{[^}]*max-width:\s*100%/)
  })
})
