/**
 * Unsloth-parity local & cloud AI provider preset catalog and unified sync status helpers.
 *
 * Kept free of runtime `@morehelm/shared` imports so `node --test` can import
 * and test it directly under Node's strip-types ESM loader.
 */

export type ProviderPresetCategory = 'local' | 'cloud'

export type PresetLocalKind = 'unsloth' | 'ollama' | 'lmstudio' | 'vllm' | 'custom'

export interface ProviderPreset {
  id: string
  name: string
  category: ProviderPresetCategory
  icon: string
  summary: string
  defaultBaseUrl: string
  /** Set for local OpenAI-compatible servers. */
  serverKind?: PresetLocalKind
  /** Suggested short slug when `serverKind === 'custom'`. */
  customSlug?: string
  /** Provider key id + env var hint for cloud API-key providers. */
  providerId?: string
  envVar?: string
  keywords: readonly string[]
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  // Local model servers (7)
  {
    id: 'unsloth',
    name: 'Unsloth Studio',
    category: 'local',
    icon: 'unsloth',
    summary: 'Local GPU server · :8888',
    defaultBaseUrl: 'http://127.0.0.1:8888',
    serverKind: 'unsloth',
    keywords: ['unsloth', 'gpu', 'local', 'studio', '8888'],
  },
  {
    id: 'ollama',
    name: 'Ollama',
    category: 'local',
    icon: 'ollama',
    summary: 'Local models · :11434',
    defaultBaseUrl: 'http://127.0.0.1:11434',
    serverKind: 'ollama',
    keywords: ['ollama', 'local', 'gguf', '11434'],
  },
  {
    id: 'lmstudio',
    name: 'LM Studio',
    category: 'local',
    icon: 'lmstudio',
    summary: 'Desktop server · :1234',
    defaultBaseUrl: 'http://127.0.0.1:1234',
    serverKind: 'lmstudio',
    keywords: ['lmstudio', 'lm studio', 'desktop', '1234'],
  },
  {
    id: 'vllm',
    name: 'vLLM',
    category: 'local',
    icon: 'vllm',
    summary: 'High-throughput · :8000',
    defaultBaseUrl: 'http://127.0.0.1:8000',
    serverKind: 'vllm',
    keywords: ['vllm', 'serving', 'cuda', '8000'],
  },
  {
    id: 'llamacpp',
    name: 'llama.cpp',
    category: 'local',
    icon: 'model',
    summary: 'llama-server · :9931',
    defaultBaseUrl: 'http://127.0.0.1:9931/v1',
    serverKind: 'custom',
    customSlug: 'llamacpp',
    keywords: ['llama.cpp', 'llamacpp', 'llama-server', 'gguf', '9931'],
  },
  {
    id: 'localai',
    name: 'LocalAI',
    category: 'local',
    icon: 'model',
    summary: 'Self-hosted API · :8080',
    defaultBaseUrl: 'http://127.0.0.1:8080/v1',
    serverKind: 'custom',
    customSlug: 'localai',
    keywords: ['localai', 'self-hosted', '8080', 'docker'],
  },
  {
    id: 'custom',
    name: 'Custom server',
    category: 'local',
    icon: 'model',
    summary: 'Any OpenAI-compatible /v1 API',
    defaultBaseUrl: '',
    serverKind: 'custom',
    keywords: ['custom', 'openai-compatible', 'sglang', 'litellm', 'proxy'],
  },

  // Cloud providers & gateways (23)
  {
    id: 'anthropic',
    name: 'Claude (Anthropic)',
    category: 'cloud',
    icon: 'claude',
    summary: 'Claude models via API key',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    providerId: 'anthropic',
    envVar: 'ANTHROPIC_API_KEY',
    keywords: ['claude', 'anthropic', 'sonnet', 'opus', 'haiku'],
  },
  {
    id: 'openai',
    name: 'OpenAI / Codex',
    category: 'cloud',
    icon: 'openai',
    summary: 'GPT & Codex models via API key',
    defaultBaseUrl: 'https://api.openai.com/v1',
    providerId: 'openai',
    envVar: 'OPENAI_API_KEY',
    keywords: ['openai', 'gpt', 'codex', 'o3', 'chatgpt'],
  },
  {
    id: 'google',
    name: 'Google Gemini',
    category: 'cloud',
    icon: 'gemini',
    summary: 'Gemini models via API key',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    providerId: 'google',
    envVar: 'GEMINI_API_KEY',
    keywords: ['google', 'gemini', 'aistudio', 'flash', 'pro'],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    category: 'cloud',
    icon: 'openrouter',
    summary: 'Gateway to 300+ cloud models',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    providerId: 'openrouter',
    envVar: 'OPENROUTER_API_KEY',
    keywords: ['openrouter', 'gateway', 'router', 'multi-provider'],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    category: 'cloud',
    icon: 'model',
    summary: 'DeepSeek chat & reasoning',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    providerId: 'deepseek',
    envVar: 'DEEPSEEK_API_KEY',
    keywords: ['deepseek', 'r1', 'v3', 'reasoning'],
  },
  {
    id: 'groq',
    name: 'Groq',
    category: 'cloud',
    icon: 'model',
    summary: 'Ultra-fast LPU inference',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    providerId: 'groq',
    envVar: 'GROQ_API_KEY',
    keywords: ['groq', 'lpu', 'llama', 'fast'],
  },
  {
    id: 'together',
    name: 'Together AI',
    category: 'cloud',
    icon: 'model',
    summary: 'Open-weights cloud inference',
    defaultBaseUrl: 'https://api.together.xyz/v1',
    providerId: 'together',
    envVar: 'TOGETHER_API_KEY',
    keywords: ['together', 'together.ai', 'open weights'],
  },
  {
    id: 'fireworks',
    name: 'Fireworks AI',
    category: 'cloud',
    icon: 'model',
    summary: 'Low-latency open models',
    defaultBaseUrl: 'https://api.fireworks.ai/inference/v1',
    providerId: 'fireworks',
    envVar: 'FIREWORKS_API_KEY',
    keywords: ['fireworks', 'firefunction', 'fast'],
  },
  {
    id: 'mistral',
    name: 'Mistral AI',
    category: 'cloud',
    icon: 'model',
    summary: 'Mistral, Devstral & Codestral',
    defaultBaseUrl: 'https://api.mistral.ai/v1',
    providerId: 'mistral',
    envVar: 'MISTRAL_API_KEY',
    keywords: ['mistral', 'codestral', 'devstral', 'magistral'],
  },
  {
    id: 'xai',
    name: 'xAI (Grok)',
    category: 'cloud',
    icon: 'model',
    summary: 'Grok chat & reasoning models',
    defaultBaseUrl: 'https://api.x.ai/v1',
    providerId: 'xai',
    envVar: 'XAI_API_KEY',
    keywords: ['xai', 'grok'],
  },
  {
    id: 'perplexity',
    name: 'Perplexity',
    category: 'cloud',
    icon: 'model',
    summary: 'Sonar grounded web models',
    defaultBaseUrl: 'https://api.perplexity.ai',
    providerId: 'perplexity',
    envVar: 'PERPLEXITY_API_KEY',
    keywords: ['perplexity', 'sonar', 'search'],
  },
  {
    id: 'cohere',
    name: 'Cohere',
    category: 'cloud',
    icon: 'model',
    summary: 'Command enterprise models',
    defaultBaseUrl: 'https://api.cohere.ai/compatibility/v1',
    providerId: 'cohere',
    envVar: 'COHERE_API_KEY',
    keywords: ['cohere', 'command', 'aya'],
  },
  {
    id: 'cerebras',
    name: 'Cerebras',
    category: 'cloud',
    icon: 'model',
    summary: 'Wafer-scale fast inference',
    defaultBaseUrl: 'https://api.cerebras.ai/v1',
    providerId: 'cerebras',
    envVar: 'CEREBRAS_API_KEY',
    keywords: ['cerebras', 'fast', 'llama', 'qwen'],
  },
  {
    id: 'deepinfra',
    name: 'DeepInfra',
    category: 'cloud',
    icon: 'model',
    summary: 'Serverless open-model API',
    defaultBaseUrl: 'https://api.deepinfra.com/v1/openai',
    providerId: 'deepinfra',
    envVar: 'DEEPINFRA_API_KEY',
    keywords: ['deepinfra', 'serverless', 'open models'],
  },
  {
    id: 'sambanova',
    name: 'SambaNova',
    category: 'cloud',
    icon: 'model',
    summary: 'High-speed RDU inference',
    defaultBaseUrl: 'https://api.sambanova.ai/v1',
    providerId: 'sambanova',
    envVar: 'SAMBANOVA_API_KEY',
    keywords: ['sambanova', 'rdu', 'fast'],
  },
  {
    id: 'huggingface',
    name: 'Hugging Face',
    category: 'cloud',
    icon: 'model',
    summary: 'Inference Providers router',
    defaultBaseUrl: 'https://router.huggingface.co/v1',
    providerId: 'huggingface',
    envVar: 'HF_TOKEN',
    keywords: ['huggingface', 'hf', 'router', 'open weights'],
  },
  {
    id: 'nvidia',
    name: 'NVIDIA NIM',
    category: 'cloud',
    icon: 'model',
    summary: 'NIM hosted GPU catalog',
    defaultBaseUrl: 'https://integrate.api.nvidia.com/v1',
    providerId: 'nvidia',
    envVar: 'NVIDIA_API_KEY',
    keywords: ['nvidia', 'nim', 'build.nvidia.com', 'nemotron'],
  },
  {
    id: 'siliconflow',
    name: 'SiliconFlow',
    category: 'cloud',
    icon: 'model',
    summary: 'Cloud open-model inference',
    defaultBaseUrl: 'https://api.siliconflow.com/v1',
    providerId: 'siliconflow',
    envVar: 'SILICONFLOW_API_KEY',
    keywords: ['siliconflow', 'deepseek', 'qwen'],
  },
  {
    id: 'kimi',
    name: 'Moonshot / Kimi',
    category: 'cloud',
    icon: 'model',
    summary: 'Kimi K2 & long-context API',
    defaultBaseUrl: 'https://api.moonshot.ai/v1',
    providerId: 'kimi',
    envVar: 'MOONSHOT_API_KEY',
    keywords: ['kimi', 'moonshot', 'k2'],
  },
  {
    id: 'zai',
    name: 'Z.ai / GLM',
    category: 'cloud',
    icon: 'model',
    summary: 'Zhipu GLM models via API',
    defaultBaseUrl: 'https://api.z.ai/api/paas/v4',
    providerId: 'zai',
    envVar: 'ZHIPU_API_KEY',
    keywords: ['zai', 'z.ai', 'zhipu', 'glm', 'bigmodel'],
  },
  {
    id: 'qwen',
    name: 'Qwen / DashScope',
    category: 'cloud',
    icon: 'model',
    summary: 'Qwen models via DashScope',
    defaultBaseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    providerId: 'qwen',
    envVar: 'DASHSCOPE_API_KEY',
    keywords: ['qwen', 'dashscope', 'alibaba', 'qwencloud'],
  },
  {
    id: 'bedrock',
    name: 'Amazon Bedrock',
    category: 'cloud',
    icon: 'model',
    summary: 'AWS OpenAI-compatible proxy',
    defaultBaseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1',
    providerId: 'bedrock',
    envVar: 'AWS_BEARER_TOKEN_BEDROCK',
    keywords: ['aws', 'amazon', 'bedrock', 'enterprise'],
  },
  {
    id: 'azure',
    name: 'Azure OpenAI',
    category: 'cloud',
    icon: 'model',
    summary: 'Enterprise Azure deployments',
    defaultBaseUrl: '',
    providerId: 'azure',
    envVar: 'AZURE_OPENAI_API_KEY',
    keywords: ['azure', 'microsoft', 'foundry', 'enterprise'],
  },
]

export function filterProviderPresets(
  presets: readonly ProviderPreset[],
  category: 'all' | ProviderPresetCategory,
  query: string,
): ProviderPreset[] {
  const normalized = query.trim().toLowerCase()
  const tokens = normalized ? normalized.split(/\s+/).filter(Boolean) : []

  return presets.filter((preset) => {
    // When a search query is typed, search across both categories if caller passes 'all'.
    if (category !== 'all' && preset.category !== category) return false
    if (tokens.length === 0) return true
    const haystack = [
      preset.id,
      preset.name,
      preset.summary,
      preset.defaultBaseUrl,
      preset.envVar ?? '',
      ...preset.keywords,
    ]
      .join(' ')
      .toLowerCase()
    return tokens.every((token) => haystack.includes(token))
  })
}

export interface ProviderGridStatusInput {
  /** Keys like `ollama` or `custom:llamacpp` configured on at least one device. */
  configuredServerKeys: ReadonlySet<string>
  /** Server keys that exist on a remote device but are unsent or stale. */
  needsSyncServerKeys: ReadonlySet<string>
  /** Saved hub API key provider ids. */
  savedKeyIds: ReadonlySet<string>
  /** Saved hub API key provider ids that are unsent or stale on any remote device. */
  needsSyncKeyIds: ReadonlySet<string>
  /** Active provider ids currently reporting models on at least one device. */
  activeProviderIds: ReadonlySet<string>
}

export interface ProviderPresetStatusBadge {
  state: 'needs_sync' | 'connected' | 'key_saved' | 'active'
  label: string
  tone: 'warn' | 'ok'
}

export function serverPresetKey(kind: string, providerSlug?: string): string {
  return kind === 'custom' && providerSlug ? `custom:${providerSlug}` : kind
}

export function resolveProviderPresetStatus(
  preset: ProviderPreset,
  input: ProviderGridStatusInput,
): ProviderPresetStatusBadge | null {
  if (preset.category === 'local' && preset.serverKind) {
    const key = serverPresetKey(preset.serverKind, preset.customSlug)
    if (input.needsSyncServerKeys.has(key)) {
      return { state: 'needs_sync', label: 'Needs sync', tone: 'warn' }
    }
    if (input.configuredServerKeys.has(key)) {
      return { state: 'connected', label: 'Connected', tone: 'ok' }
    }
    return null
  }

  const pid = preset.providerId ?? preset.id
  if (input.needsSyncKeyIds.has(pid)) {
    return { state: 'needs_sync', label: 'Needs sync', tone: 'warn' }
  }
  if (input.savedKeyIds.has(pid)) {
    return { state: 'key_saved', label: 'Key saved', tone: 'ok' }
  }
  if (
    input.activeProviderIds.has(pid) ||
    (pid === 'anthropic' && input.activeProviderIds.has('acp-claude')) ||
    (pid === 'openai' && input.activeProviderIds.has('acp-codex'))
  ) {
    return { state: 'active', label: 'Active', tone: 'ok' }
  }
  return null
}

/**
 * Unified per-device sync badge so the provider grid above and per-device
 * rows below never disagree on `Needs sync`.
 */
export function resolveDeviceSourceSyncStatus(input: {
  canSend: boolean
  sent: boolean
  stale: boolean
}): { label: string; tone: 'warn' } | null {
  if (!input.canSend) return null
  if (!input.sent || input.stale) {
    return { label: 'Needs sync', tone: 'warn' }
  }
  return null
}
