/**
 * Curated provider preset metadata for MoreHelm's model-server and cloud
 * provider picker. Every entry holds public API metadata only (canonical
 * provider id, default base URL, environment variable hint, wire format,
 * and capability flags) — never credentials or user secrets.
 */

export type ProviderPresetCategory = 'local' | 'cloud' | 'gateway'
export type ProviderApiFormat = 'openai-compatible' | 'anthropic' | 'gemini' | 'native'
export type ProviderPresetLocalKind = 'ollama' | 'lmstudio' | 'vllm' | 'unsloth' | 'custom'

export interface ProviderPresetCapabilities {
  streaming: boolean
  toolCalling: boolean
  vision: boolean
  reasoning: boolean
}

export interface ProviderPreset {
  /** Canonical lowercase provider id (matches OpenCode / MoreHelm provider ids). */
  id: string
  /** Display name shown in Settings and model pickers. */
  name: string
  /** Local inference runtime, direct cloud provider, or multi-model/enterprise gateway. */
  category: ProviderPresetCategory
  /** Wire protocol family spoken by the provider's endpoint. */
  apiFormat: ProviderApiFormat
  /** Default API base URL; omitted when the caller must supply a deployment-specific URL. */
  defaultBaseUrl?: string
  /** True when the user must supply their own base URL (e.g. Azure deployment or custom server). */
  baseUrlRequired?: boolean
  /** True when an API key is expected; false for keyless local inference servers. */
  requiresApiKey: boolean
  /** Standard environment variable holding the provider's API key, when applicable. */
  envVar?: string
  /** Concise summary shown beside the provider option. */
  description: string
  /** Public documentation URL for endpoint and key setup. */
  docsUrl?: string
  /** Corresponding local-provider kind when configured on a device. */
  localKind?: ProviderPresetLocalKind
  /** Model capability flags supported across the provider's primary catalog. */
  capabilities: ProviderPresetCapabilities
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  // ---- Local & self-hosted inference runtimes --------------------------------
  {
    id: 'unsloth',
    name: 'Unsloth Studio',
    category: 'local',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'http://127.0.0.1:8888',
    requiresApiKey: false,
    description: 'Local Unsloth Studio server for fine-tuning and running open-weight models.',
    docsUrl: 'https://docs.unsloth.ai',
    localKind: 'unsloth',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'ollama',
    name: 'Ollama',
    category: 'local',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    requiresApiKey: false,
    description: 'Local model runner with one-command pulls and automatic model discovery.',
    docsUrl: 'https://ollama.com',
    localKind: 'ollama',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'lmstudio',
    name: 'LM Studio',
    category: 'local',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    requiresApiKey: false,
    description: 'Desktop local LLM runtime for GGUF and MLX models with OpenAI-compatible API.',
    docsUrl: 'https://lmstudio.ai/docs',
    localKind: 'lmstudio',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'vllm',
    name: 'vLLM',
    category: 'local',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'http://127.0.0.1:8000/v1',
    requiresApiKey: false,
    description: 'High-throughput GPU inference server with PagedAttention and OpenAI API.',
    docsUrl: 'https://docs.vllm.ai',
    localKind: 'vllm',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'llama-cpp',
    name: 'llama.cpp Server',
    category: 'local',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'http://127.0.0.1:8080/v1',
    requiresApiKey: false,
    description: 'Lightweight GGUF inference server (`llama-server`) for CPU and GPU hosts.',
    docsUrl: 'https://github.com/ggml-org/llama.cpp',
    localKind: 'custom',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'mlx',
    name: 'MLX LM Server',
    category: 'local',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'http://127.0.0.1:11234/v1',
    requiresApiKey: false,
    description: 'Apple Silicon native local inference server powered by MLX.',
    docsUrl: 'https://github.com/ml-explore/mlx-lm',
    localKind: 'custom',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'sglang',
    name: 'SGLang',
    category: 'local',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'http://127.0.0.1:30000/v1',
    requiresApiKey: false,
    description: 'Fast structured-generation serving runtime with RadixAttention.',
    docsUrl: 'https://docs.sglang.ai',
    localKind: 'custom',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'custom',
    name: 'Custom OpenAI-Compatible',
    category: 'local',
    apiFormat: 'openai-compatible',
    baseUrlRequired: true,
    requiresApiKey: false,
    description: 'Connect any self-hosted or private endpoint exposing an OpenAI-compatible API.',
    localKind: 'custom',
    capabilities: { streaming: true, toolCalling: true, vision: false, reasoning: false },
  },

  // ---- Direct cloud model providers ------------------------------------------
  {
    id: 'anthropic',
    name: 'Anthropic',
    category: 'cloud',
    apiFormat: 'anthropic',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    requiresApiKey: true,
    envVar: 'ANTHROPIC_API_KEY',
    description: 'Claude models for coding, analysis, vision, and extended reasoning.',
    docsUrl: 'https://docs.anthropic.com',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'openai',
    name: 'OpenAI',
    category: 'cloud',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'https://api.openai.com/v1',
    requiresApiKey: true,
    envVar: 'OPENAI_API_KEY',
    description: 'GPT and o-series models with native tool use, vision, and reasoning.',
    docsUrl: 'https://platform.openai.com/docs',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'google',
    name: 'Google Gemini',
    category: 'cloud',
    apiFormat: 'gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    requiresApiKey: true,
    envVar: 'GOOGLE_GENERATIVE_AI_API_KEY',
    description: 'Gemini models via Google AI Studio with long-context multimodal support.',
    docsUrl: 'https://ai.google.dev/gemini-api/docs',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    category: 'cloud',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    requiresApiKey: true,
    envVar: 'DEEPSEEK_API_KEY',
    description: 'DeepSeek chat and reasoning models via OpenAI-compatible API.',
    docsUrl: 'https://api-docs.deepseek.com',
    capabilities: { streaming: true, toolCalling: true, vision: false, reasoning: true },
  },
  {
    id: 'xai',
    name: 'xAI',
    category: 'cloud',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'https://api.x.ai/v1',
    requiresApiKey: true,
    envVar: 'XAI_API_KEY',
    description: 'Grok models with tool calling, vision, and reasoning.',
    docsUrl: 'https://docs.x.ai',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'mistral',
    name: 'Mistral AI',
    category: 'cloud',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'https://api.mistral.ai/v1',
    requiresApiKey: true,
    envVar: 'MISTRAL_API_KEY',
    description: 'Mistral, Codestral, and Pixtral hosted models.',
    docsUrl: 'https://docs.mistral.ai',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'groq',
    name: 'Groq',
    category: 'cloud',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    requiresApiKey: true,
    envVar: 'GROQ_API_KEY',
    description: 'Ultra-low-latency LPU inference for Llama, Qwen, and Mixtral models.',
    docsUrl: 'https://console.groq.com/docs',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'togetherai',
    name: 'Together AI',
    category: 'cloud',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'https://api.together.xyz/v1',
    requiresApiKey: true,
    envVar: 'TOGETHER_API_KEY',
    description: 'Serverless and dedicated hosting for open-weight models.',
    docsUrl: 'https://docs.together.ai',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'fireworks',
    name: 'Fireworks AI',
    category: 'cloud',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'https://api.fireworks.ai/inference/v1',
    requiresApiKey: true,
    envVar: 'FIREWORKS_API_KEY',
    description: 'Fast serverless and fine-tuned open-model inference.',
    docsUrl: 'https://docs.fireworks.ai',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'cerebras',
    name: 'Cerebras',
    category: 'cloud',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'https://api.cerebras.ai/v1',
    requiresApiKey: true,
    envVar: 'CEREBRAS_API_KEY',
    description: 'Wafer-scale high-speed inference for open-weight models.',
    docsUrl: 'https://inference-docs.cerebras.ai',
    capabilities: { streaming: true, toolCalling: true, vision: false, reasoning: true },
  },
  {
    id: 'cohere',
    name: 'Cohere',
    category: 'cloud',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'https://api.cohere.ai/compatibility/v1',
    requiresApiKey: true,
    envVar: 'COHERE_API_KEY',
    description: 'Command enterprise models for grounded synthesis and tool use.',
    docsUrl: 'https://docs.cohere.com',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'perplexity',
    name: 'Perplexity',
    category: 'cloud',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'https://api.perplexity.ai',
    requiresApiKey: true,
    envVar: 'PERPLEXITY_API_KEY',
    description: 'Sonar search-grounded models for live web answers and citations.',
    docsUrl: 'https://docs.perplexity.ai',
    capabilities: { streaming: true, toolCalling: false, vision: false, reasoning: true },
  },
  {
    id: 'deepinfra',
    name: 'DeepInfra',
    category: 'cloud',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'https://api.deepinfra.com/v1/openai',
    requiresApiKey: true,
    envVar: 'DEEPINFRA_API_KEY',
    description: 'Pay-per-token serverless inference for popular open models.',
    docsUrl: 'https://deepinfra.com/docs',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'nvidia',
    name: 'NVIDIA NIM',
    category: 'cloud',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'https://integrate.api.nvidia.com/v1',
    requiresApiKey: true,
    envVar: 'NVIDIA_API_KEY',
    description: 'NVIDIA-hosted NIM microservices for Nemotron and open foundation models.',
    docsUrl: 'https://docs.api.nvidia.com',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'moonshot',
    name: 'Moonshot (Kimi)',
    category: 'cloud',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'https://api.moonshot.ai/v1',
    requiresApiKey: true,
    envVar: 'MOONSHOT_API_KEY',
    description: 'Kimi long-context and agentic coding models.',
    docsUrl: 'https://platform.moonshot.ai/docs',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'alibaba',
    name: 'Alibaba Qwen (DashScope)',
    category: 'cloud',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    requiresApiKey: true,
    envVar: 'DASHSCOPE_API_KEY',
    description: 'Hosted Qwen and QwQ models through DashScope OpenAI-compatible API.',
    docsUrl: 'https://www.alibabacloud.com/help/en/model-studio',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'minimax',
    name: 'MiniMax',
    category: 'cloud',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'https://api.minimax.io/v1',
    requiresApiKey: true,
    envVar: 'MINIMAX_API_KEY',
    description: 'MiniMax hosted text and coding models.',
    docsUrl: 'https://platform.minimax.io/docs',
    capabilities: { streaming: true, toolCalling: true, vision: false, reasoning: true },
  },
  {
    id: 'zai',
    name: 'Z.AI (GLM)',
    category: 'cloud',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'https://api.z.ai/api/paas/v4',
    requiresApiKey: true,
    envVar: 'ZAI_API_KEY',
    description: 'GLM coding, vision, and general-purpose models.',
    docsUrl: 'https://docs.z.ai',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'baseten',
    name: 'Baseten',
    category: 'cloud',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'https://inference.baseten.co/v1',
    requiresApiKey: true,
    envVar: 'BASETEN_API_KEY',
    description: 'High-performance dedicated and serverless model deployments on Baseten.',
    docsUrl: 'https://docs.baseten.co',
    capabilities: { streaming: true, toolCalling: true, vision: false, reasoning: true },
  },

  // ---- Multi-model gateways & enterprise cloud platforms ---------------------
  {
    id: 'openrouter',
    name: 'OpenRouter',
    category: 'gateway',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    requiresApiKey: true,
    envVar: 'OPENROUTER_API_KEY',
    description: 'Unified API gateway routing across hundreds of cloud and open models.',
    docsUrl: 'https://openrouter.ai/docs',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'huggingface',
    name: 'Hugging Face Inference',
    category: 'gateway',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'https://router.huggingface.co/v1',
    requiresApiKey: true,
    envVar: 'HF_TOKEN',
    description: 'Hugging Face Inference Providers router for open-weight models.',
    docsUrl: 'https://huggingface.co/docs/inference-providers',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'vercel',
    name: 'Vercel AI Gateway',
    category: 'gateway',
    apiFormat: 'openai-compatible',
    defaultBaseUrl: 'https://ai-gateway.vercel.sh/v1',
    requiresApiKey: true,
    envVar: 'AI_GATEWAY_API_KEY',
    description: 'Multi-provider AI gateway with unified billing and failover routing.',
    docsUrl: 'https://vercel.com/docs/ai-gateway',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'azure',
    name: 'Azure OpenAI',
    category: 'gateway',
    apiFormat: 'openai-compatible',
    baseUrlRequired: true,
    requiresApiKey: true,
    envVar: 'AZURE_OPENAI_API_KEY',
    description: 'Enterprise OpenAI deployments hosted inside your Azure tenant.',
    docsUrl: 'https://learn.microsoft.com/azure/ai-services/openai',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'bedrock',
    name: 'Amazon Bedrock',
    category: 'gateway',
    apiFormat: 'native',
    baseUrlRequired: true,
    requiresApiKey: true,
    envVar: 'AWS_BEARER_TOKEN_BEDROCK',
    description: 'Managed AWS foundation models with regional enterprise compliance.',
    docsUrl: 'https://docs.aws.amazon.com/bedrock',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
  {
    id: 'vertex',
    name: 'Google Vertex AI',
    category: 'gateway',
    apiFormat: 'gemini',
    baseUrlRequired: true,
    requiresApiKey: true,
    envVar: 'GOOGLE_VERTEX_API_KEY',
    description: 'Enterprise Gemini and partner models hosted in Google Cloud.',
    docsUrl: 'https://cloud.google.com/vertex-ai/docs',
    capabilities: { streaming: true, toolCalling: true, vision: true, reasoning: true },
  },
]

const PRESETS_BY_ID = new Map<string, ProviderPreset>(
  PROVIDER_PRESETS.map((preset) => [preset.id, preset]),
)

export function isProviderPresetCategory(value: unknown): value is ProviderPresetCategory {
  return value === 'local' || value === 'cloud' || value === 'gateway'
}

export function findProviderPreset(id: string): ProviderPreset | undefined {
  return PRESETS_BY_ID.get(id.trim().toLowerCase())
}

export function listProviderPresets(filter?: {
  category?: ProviderPresetCategory
  apiFormat?: ProviderApiFormat
}): ProviderPreset[] {
  return PROVIDER_PRESETS.filter((preset) => {
    if (filter?.category && preset.category !== filter.category) return false
    if (filter?.apiFormat && preset.apiFormat !== filter.apiFormat) return false
    return true
  })
}

export function defaultEnvVarForProviderPreset(id: string): string | undefined {
  return findProviderPreset(id)?.envVar
}
