import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it } from 'node:test'

import {
  ONE_CLICK_MCP_PRESETS,
  buildGitHubOAuthSetupUrl,
  buildOAuthSetupLink,
  buildSlackManifestUrl,
  buildSlackManifestYaml,
  buildSubscriptionSetupCommand,
  extractRegisteredConnectorResult,
  hasOneClickDcrAlternative,
  normalizeMcpUrlKey,
  validateCustomMcpUrl,
} from '../apps/web/src/oauth-setup-links.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..')

function readWeb(relPath: string): string {
  return readFileSync(resolve(REPO_ROOT, 'apps/web/src', relPath), 'utf8')
}

describe('Windows PowerShell 5.1-safe subscription setup commands', () => {
  it('never joins install and sign-in commands with && and uses clean two-line newline format', () => {
    const cases = [
      { installHint: 'npm install -g @anthropic-ai/claude-code', signInCommand: 'claude' },
      { installHint: 'npm install -g @openai/codex', signInCommand: 'codex login' },
      { installHint: 'npm install -g @google/gemini-cli', signInCommand: 'gemini' },
    ]
    for (const c of cases) {
      const setupCmd = buildSubscriptionSetupCommand({
        status: 'not_set_up',
        installHint: c.installHint,
        signInCommand: c.signInCommand,
      })
      assert.equal(setupCmd.includes('&&'), false, `setup command must not contain &&: ${setupCmd}`)
      assert.equal(setupCmd, `${c.installHint}\n${c.signInCommand}`)

      const signInCmd = buildSubscriptionSetupCommand({
        status: 'needs_signin',
        installHint: c.installHint,
        signInCommand: c.signInCommand,
      })
      assert.equal(signInCmd, c.signInCommand)
      assert.equal(signInCmd.includes('&&'), false)
    }
  })
})

describe('Pre-filled OAuth setup deep links (Slack Manifest, GitHub, Cloud consoles)', () => {
  const callbackUrl = 'https://hub.example.com/api/oauth-connectors/callback'

  it('builds a valid pre-filled Slack App Manifest URL encoding hub callback and scopes', () => {
    const yaml = buildSlackManifestYaml(callbackUrl)
    assert.match(yaml, /name:\s*"MoreHelm"/)
    assert.match(yaml, /https:\/\/hub\.example\.com\/api\/oauth-connectors\/callback/)
    assert.match(yaml, /channels:read/)
    assert.match(yaml, /chat:write/)

    const url = buildSlackManifestUrl(callbackUrl)
    const parsed = new URL(url)
    assert.equal(parsed.origin, 'https://api.slack.com')
    assert.equal(parsed.pathname, '/apps')
    assert.equal(parsed.searchParams.get('new_app'), '1')
    assert.equal(parsed.searchParams.get('manifest_yaml'), yaml)
  })

  it('strips newlines and quotes safely from Slack YAML inputs to prevent YAML injection', () => {
    const hostile = 'https://hub.example.com/cb\n  evil_key: true'
    const yaml = buildSlackManifestYaml(hostile, 'MoreHelm\ninjected: 1')
    assert.equal(yaml.includes('evil_key:'), false)
    assert.equal(yaml.includes('injected:'), false)
  })

  it('builds a pre-filled GitHub OAuth App creation URL with hub origin and callback URL', () => {
    const url = buildGitHubOAuthSetupUrl(callbackUrl)
    const parsed = new URL(url)
    assert.equal(parsed.origin, 'https://github.com')
    assert.equal(parsed.pathname, '/settings/applications/new')
    assert.equal(parsed.searchParams.get('oauth_application[name]'), 'MoreHelm')
    assert.equal(parsed.searchParams.get('oauth_application[url]'), 'https://hub.example.com')
    assert.equal(parsed.searchParams.get('oauth_application[callback_url]'), callbackUrl)
  })

  it('returns deep links for Slack, GitHub, Google, Microsoft, Notion, and Linear', () => {
    const slack = buildOAuthSetupLink('slack', callbackUrl)
    assert.ok(slack && slack.prefilled && slack.url.startsWith('https://api.slack.com/apps?'))

    const github = buildOAuthSetupLink('github', callbackUrl)
    assert.ok(
      github &&
        github.prefilled &&
        github.url.startsWith('https://github.com/settings/applications/new?'),
    )

    const google = buildOAuthSetupLink('google', callbackUrl)
    assert.equal(google?.url, 'https://console.cloud.google.com/apis/credentials')

    const microsoft = buildOAuthSetupLink('microsoft', callbackUrl)
    assert.equal(
      microsoft?.url,
      'https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
    )

    assert.equal(hasOneClickDcrAlternative('notion'), true)
    assert.equal(hasOneClickDcrAlternative('linear'), true)
    assert.equal(hasOneClickDcrAlternative('slack'), false)
    assert.equal(buildOAuthSetupLink('generic', callbackUrl), null)
  })
})

describe('One-click Remote MCP DCR presets & custom URL validation', () => {
  it('lists all 6 official Remote MCP presets with strict https:// URLs', () => {
    const ids = ONE_CLICK_MCP_PRESETS.map((p) => p.id)
    assert.deepEqual(ids, ['notion', 'linear', 'atlassian', 'figma', 'sentry', 'stripe'])
    for (const preset of ONE_CLICK_MCP_PRESETS) {
      assert.ok(preset.mcpUrl.startsWith('https://'), `${preset.id} must use https://`)
    }
  })

  it('validates custom Remote MCP URLs strictly (https only, no credentials)', () => {
    const valid = validateCustomMcpUrl('https://mcp.example.com/v1/mcp')
    assert.equal(valid.ok, true)
    if (valid.ok) {
      assert.equal(valid.url, 'https://mcp.example.com/v1/mcp')
      assert.ok(valid.suggestedName.length > 0)
    }

    assert.equal(validateCustomMcpUrl('http://mcp.example.com').ok, false)
    assert.equal(validateCustomMcpUrl('javascript:alert(1)').ok, false)
    assert.equal(validateCustomMcpUrl('https://alice:secret@mcp.example.com').ok, false)
    assert.equal(validateCustomMcpUrl('').ok, false)

    assert.equal(normalizeMcpUrlKey('  HTTPS://MCP.Notion.com/mcp///  '), 'https://mcp.notion.com/mcp')
    const started = Date.now()
    assert.equal(normalizeMcpUrlKey(`https://mcp.example.com/${'/'.repeat(40_000)}`), 'https://mcp.example.com')
    assert.ok(Date.now() - started < 200)
  })

  it('extracts registered connector id and validated https authorizeUrl from server responses', () => {
    assert.deepEqual(
      extractRegisteredConnectorResult({
        app: { id: 'app-1' },
        authorizeUrl: 'https://auth.example.com/oauth/authorize?code_challenge=abc',
      }),
      {
        appId: 'app-1',
        authorizeUrl: 'https://auth.example.com/oauth/authorize?code_challenge=abc',
      },
    )
    assert.deepEqual(
      extractRegisteredConnectorResult({
        connector: { id: 'conn-2' },
        authorizeUrl: 'javascript:alert(1)',
      }),
      {
        appId: 'conn-2',
        authorizeUrl: null,
      },
    )
    assert.deepEqual(extractRegisteredConnectorResult({ id: 'raw-3' }), {
      appId: 'raw-3',
      authorizeUrl: null,
    })
  })
})

describe('OAuthConnectorsPanel & BrandIcon DCR UI integration contracts', () => {
  it('OAuthConnectorsPanel mounts One-click connect DCR strip, Custom Remote MCP URL, and pre-filled setup links', () => {
    const src = readWeb('components/OAuthConnectorsPanel.tsx')
    assert.match(src, /One-click connect \(no Client ID needed\)/)
    assert.match(src, /\/api\/oauth-connectors\/register-mcp/)
    assert.match(src, /Custom Remote MCP URL/)
    assert.match(src, /1-click available above/)
    assert.match(src, /buildOAuthSetupLink/)
    assert.match(src, /ONE_CLICK_MCP_PRESETS/)
    assert.match(
      src,
      /Uses standard MCP OAuth 2\.1 Dynamic Client Registration with PKCE — tokens stay encrypted on your hub\./,
    )
  })

  it('BrandIcon renders offline monochrome currentColor marks for figma, atlassian, sentry, and stripe', () => {
    const src = readWeb('components/BrandIcon.tsx')
    for (const icon of ['figma', 'atlassian', 'sentry', 'stripe']) {
      assert.match(src, new RegExp(`['"]${icon}['"]`), `BrandIcon.tsx must support ${icon}`)
    }
    assert.doesNotMatch(src, /https?:\/\//i)
    assert.doesNotMatch(src, /#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})\b/)
  })

  it('settings-admin.css defines all DCR quick-connect and setup-link classes', () => {
    const css = readWeb('styles/settings-admin.css')
    for (const cls of [
      '.dcr-section',
      '.dcr-section-head',
      '.dcr-picker-grid',
      '.dcr-card',
      '.dcr-custom-form',
      '.oauth-setup-link',
      '.subscription-cmd-pre',
    ]) {
      assert.ok(css.includes(cls), `settings-admin.css must define ${cls}`)
    }
  })
})
