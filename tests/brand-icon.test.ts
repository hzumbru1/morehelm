import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BRAND_ICON_KEYS,
  resolveBrandIconKey,
  type BrandIconKey,
} from '../apps/web/src/brand-icons.ts'

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url))
const BRAND_ICON_TSX = join(PROJECT_ROOT, 'apps/web/src/components/BrandIcon.tsx')
const SETTINGS_CSS = join(PROJECT_ROOT, 'apps/web/src/styles/settings-admin.css')

test('resolveBrandIconKey maps OAuth / app connectors and aliases', () => {
  const cases: Array<[string, BrandIconKey]> = [
    ['microsoft365', 'microsoft365'],
    ['microsoft', 'microsoft365'],
    ['microsoft-365', 'microsoft365'],
    ['Microsoft 365 (Entra ID)', 'microsoft365'],
    ['outlook', 'microsoft365'],
    ['m365', 'microsoft365'],
    ['google', 'google'],
    ['google-workspace', 'google'],
    ['Google Workspace', 'google'],
    ['gmail', 'google'],
    ['github', 'github'],
    ['GitHub', 'github'],
    ['slack', 'slack'],
    ['Slack', 'slack'],
    ['notion', 'notion'],
    ['Notion', 'notion'],
    ['linear', 'linear'],
    ['Linear', 'linear'],
    ['activepieces', 'activepieces'],
    ['Activepieces', 'activepieces'],
    ['generic', 'app'],
    ['app', 'app'],
    ['unknown-connector', 'app'],
    ['', 'app'],
  ]
  for (const [input, expected] of cases) {
    assert.equal(resolveBrandIconKey(input), expected, `Expected "${input}" -> "${expected}"`)
  }
})

test('resolveBrandIconKey maps AI providers, local model servers, and agents', () => {
  const cases: Array<[string, BrandIconKey]> = [
    ['unsloth', 'unsloth'],
    ['Unsloth Studio', 'unsloth'],
    ['shared-unsloth-gpu', 'unsloth'],
    ['claude', 'claude'],
    ['anthropic', 'claude'],
    ['acp-claude', 'claude'],
    ['anthropic/claude-sonnet-4', 'claude'],
    ['openai', 'openai'],
    ['codex', 'openai'],
    ['acp-codex', 'openai'],
    ['ChatGPT', 'openai'],
    ['gemini', 'gemini'],
    ['acp-gemini', 'gemini'],
    ['Google Gemini', 'gemini'],
    ['google/gemini-2.5-pro', 'gemini'],
    ['ollama', 'ollama'],
    ['Office Ollama', 'ollama'],
    ['lmstudio', 'lmstudio'],
    ['LM Studio', 'lmstudio'],
    ['lm-studio', 'lmstudio'],
    ['vllm', 'vllm'],
    ['vLLM', 'vllm'],
    ['opencode', 'opencode'],
    ['OpenCode', 'opencode'],
    ['openrouter', 'openrouter'],
    ['OpenRouter', 'openrouter'],
    ['custom', 'model'],
    ['Other (OpenAI-compatible)', 'model'],
    ['model', 'model'],
  ]
  for (const [input, expected] of cases) {
    assert.equal(resolveBrandIconKey(input), expected, `Expected "${input}" -> "${expected}"`)
  }
  assert.equal(resolveBrandIconKey('my-private-server', 'model'), 'model')
})

test('resolveBrandIconKey maps starter MCP servers and tools', () => {
  const cases: Array<[string, BrandIconKey]> = [
    ['mcp', 'mcp'],
    ['browser', 'browser'],
    ['playwright', 'browser'],
    ['Browser (Playwright)', 'browser'],
    ['fetch', 'browser'],
    ['Web pages', 'browser'],
    ['filesystem', 'filesystem'],
    ['Files', 'filesystem'],
    ['search', 'search'],
    ['searxng', 'search'],
    ['brave', 'search'],
    ['tavily', 'search'],
    ['database', 'database'],
    ['postgres', 'database'],
    ['sqlite', 'database'],
    ['terminal', 'terminal'],
    ['open-terminal', 'terminal'],
    ['bash', 'terminal'],
  ]
  for (const [input, expected] of cases) {
    assert.equal(resolveBrandIconKey(input), expected, `Expected "${input}" -> "${expected}"`)
  }
  assert.equal(resolveBrandIconKey('solidworks-cad-bridge', 'mcp'), 'mcp')
  assert.equal(resolveBrandIconKey('memory', 'mcp'), 'mcp')
  assert.equal(resolveBrandIconKey('sequential-thinking', 'mcp'), 'mcp')
})

test('BrandIcon.tsx is 100% offline, accessible, monochrome currentColor, and covers every key', () => {
  const src = readFileSync(BRAND_ICON_TSX, 'utf8')
  assert.match(src, /export\s*\{[^}]*\bresolveBrandIconKey\b/, 'BrandIcon.tsx must re-export resolveBrandIconKey')
  assert.match(src, /aria-hidden="true"/, 'BrandIcon.tsx must mark decorative SVG aria-hidden="true"')
  assert.doesNotMatch(src, /https?:\/\//i, 'BrandIcon.tsx must contain zero external URLs')
  assert.doesNotMatch(
    src,
    /#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})\b/,
    'BrandIcon.tsx must use currentColor / CSS tokens rather than hardcoded hex colors',
  )
  for (const key of BRAND_ICON_KEYS) {
    assert.match(
      src,
      new RegExp(`case\\s+['"]${key}['"]\\s*:`),
      `BrandIcon.tsx must render an inline SVG mark for "${key}"`,
    )
  }
})

test('Settings header puts tabs on their own row at all widths so Close never clips at ~1280px', () => {
  const css = readFileSync(SETTINGS_CSS, 'utf8')
  const tabsRootRule = css.match(/^\.settings-tabs-root\s*\{([^}]*)\}/m)
  assert.ok(tabsRootRule, '.settings-tabs-root base rule must exist')
  assert.match(tabsRootRule[1], /order:\s*10/, '.settings-tabs-root should wrap below title and actions at all widths')
  assert.match(tabsRootRule[1], /flex:\s*1\s+1\s+100%/, '.settings-tabs-root should span full header width')

  const headerRule = css.match(/^\.settings-drawer \.drawer-header\.view-header\s*\{([^}]*)\}/m)
  assert.ok(headerRule, '.settings-drawer .drawer-header.view-header base rule must exist')
  assert.match(headerRule[1], /min-width:\s*0/, 'Settings header must set min-width: 0 to prevent horizontal overflow')
})
