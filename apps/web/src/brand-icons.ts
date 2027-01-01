/**
 * Pure brand/service icon key resolution for offline inline-SVG marks.
 * Kept in a plain `.ts` module so both the web bundle and `node --test`
 * suites can import and verify it directly without JSX compilation.
 */

export const BRAND_ICON_KEYS = [
  // Apps / OAuth connectors
  'microsoft365',
  'google',
  'github',
  'slack',
  'notion',
  'linear',
  'activepieces',
  'app',
  // AI Providers / Local servers / Agents
  'unsloth',
  'claude',
  'openai',
  'gemini',
  'ollama',
  'lmstudio',
  'vllm',
  'opencode',
  'openrouter',
  'model',
  // Starter MCP / tools
  'mcp',
  'browser',
  'filesystem',
  'search',
  'database',
  'terminal',
] as const

export type BrandIconKey = (typeof BRAND_ICON_KEYS)[number]

/**
 * Resolve any provider id, connector slug, MCP server id, or human label
 * to a canonical offline {@link BrandIconKey}.
 */
export function resolveBrandIconKey(
  idOrLabel: string,
  fallback: BrandIconKey = 'app',
): BrandIconKey {
  const raw = idOrLabel.trim().toLowerCase()
  if (!raw) return fallback

  // Check custom / OpenAI-compatible before OpenAI so "Other (OpenAI-compatible)" gets `model`.
  if (
    raw === 'custom' ||
    raw.includes('openai-compatible') ||
    raw.startsWith('other (') ||
    raw === 'other'
  ) {
    return 'model'
  }

  // AI providers, local model servers & agents
  if (raw.includes('unsloth')) return 'unsloth'
  if (raw.includes('claude') || raw.includes('anthropic')) return 'claude'
  if (raw.includes('openai') || raw.includes('codex') || raw.includes('chatgpt')) return 'openai'
  // Check Gemini before Google so `google/gemini-*` and `google-ai-plan` resolve to `gemini`.
  if (
    raw.includes('gemini') ||
    raw.includes('vertex') ||
    raw.includes('google-ai-plan') ||
    raw.includes('google ai ultra') ||
    raw.includes('google ai plan')
  ) {
    return 'gemini'
  }
  if (raw.includes('ollama')) return 'ollama'
  if (raw.includes('lmstudio') || raw.includes('lm-studio') || raw.includes('lm studio')) {
    return 'lmstudio'
  }
  if (raw.includes('vllm') || raw.includes('v-llm')) return 'vllm'
  if (raw.includes('opencode') || raw.includes('open-code') || raw.includes('open code')) {
    return 'opencode'
  }
  if (raw.includes('openrouter') || raw.includes('open-router') || raw.includes('open router')) {
    return 'openrouter'
  }

  // Apps / OAuth connectors
  if (
    raw.includes('microsoft') ||
    raw.includes('m365') ||
    raw.includes('outlook') ||
    raw.includes('entra') ||
    raw.includes('onedrive')
  ) {
    return 'microsoft365'
  }
  if (raw.includes('google') || raw.includes('gmail') || raw.includes('gdrive')) return 'google'
  if (raw.includes('github')) return 'github'
  if (raw.includes('slack')) return 'slack'
  if (raw.includes('notion')) return 'notion'
  if (raw.includes('linear')) return 'linear'
  if (raw.includes('activepieces')) return 'activepieces'

  // Starter MCP / tools
  if (
    raw.includes('playwright') ||
    raw.includes('browser') ||
    raw.includes('chrome') ||
    raw === 'fetch' ||
    raw.includes('web pages') ||
    raw.includes('web-pages')
  ) {
    return 'browser'
  }
  if (raw.includes('filesystem') || raw === 'files' || raw.includes('folder')) {
    return 'filesystem'
  }
  if (
    raw.includes('search') ||
    raw.includes('searxng') ||
    raw.includes('brave') ||
    raw.includes('tavily')
  ) {
    return 'search'
  }
  if (
    raw.includes('database') ||
    raw.includes('postgres') ||
    raw.includes('sqlite') ||
    raw.includes('mysql') ||
    raw.includes('redis') ||
    raw === 'sql' ||
    raw === 'db'
  ) {
    return 'database'
  }
  if (
    raw.includes('terminal') ||
    raw.includes('shell') ||
    raw.includes('bash')
  ) {
    return 'terminal'
  }
  if (raw === 'mcp' || raw.includes('modelcontextprotocol')) return 'mcp'
  if (
    raw === 'model' ||
    raw.includes('llamacpp') ||
    raw.includes('llama.cpp') ||
    raw.includes('mistral') ||
    raw.includes('deepseek') ||
    raw.includes('groq') ||
    raw === 'xai'
  ) {
    return 'model'
  }
  if (raw === 'app' || raw === 'generic') return 'app'

  return fallback
}
