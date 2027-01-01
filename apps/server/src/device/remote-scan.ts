/**
 * Consented loopback model-server discovery executed *inside* a remote
 * Open Terminal device (`YOGA92IN11626`, Linux workstation, etc.).
 *
 * Works over both Direct (LAN/Tailscale) and Outbound Reverse-Tunnel devices,
 * and on both Windows (`curl.exe`) and macOS/Linux (`curl`). Only probes the
 * fixed loopback (`127.0.0.1`) allowlist ports — never accepts caller URLs.
 */
import type { LocalProviderKind, ProviderModel } from '@morehelm/shared'
import {
  OPENAI_COMPAT_SCAN_PORT,
  inferOpenAiCompatServerMeta,
} from '../local-provider-compat.js'
import {
  readOpenAiModels,
  type DiscoveredModelServerEntry,
} from '../local-providers.js'
import {
  fetchJsonOnDevice,
  listOpenTerminalFiles,
  type OpenTerminalConfig,
} from './open-terminal.js'

const STRICT_LOOPBACK_PROBE_URL_RE = /^http:\/\/127\.0\.0\.1:\d{2,5}\/[A-Za-z0-9/_.-]+$/

function defaultLoopbackProbe(
  config: OpenTerminalConfig,
  url: string,
  options: { isWindows?: boolean; timeoutSeconds?: number } = {},
): Promise<unknown> {
  if (!STRICT_LOOPBACK_PROBE_URL_RE.test(url)) {
    return Promise.reject(new Error('refusing non-loopback device probe URL'))
  }
  return fetchJsonOnDevice(config, url, undefined, {
    isWindows: options.isWindows,
    timeoutSeconds: options.timeoutSeconds ?? 2,
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseOllamaTags(body: unknown): ProviderModel[] {
  if (!isRecord(body) || !Array.isArray(body.models)) return []
  const models: ProviderModel[] = []
  for (const row of body.models) {
    if (!isRecord(row) || typeof row.name !== 'string' || !row.name.trim()) continue
    const raw = row.name.trim()
    models.push({ id: `ollama/${raw}`, name: raw })
  }
  return models
}

function parseLmStudioModels(body: unknown): ProviderModel[] {
  if (!isRecord(body)) return []
  const list = Array.isArray(body.models) ? body.models : Array.isArray(body.data) ? body.data : null
  if (!list) return []
  const models: ProviderModel[] = []
  for (const row of list) {
    if (!isRecord(row)) continue
    const raw =
      typeof row.key === 'string' && row.key.trim()
        ? row.key.trim()
        : typeof row.id === 'string' && row.id.trim()
          ? row.id.trim()
          : ''
    if (!raw) continue
    const display =
      typeof row.display_name === 'string' && row.display_name.trim() ? row.display_name.trim() : raw
    models.push({ id: `lmstudio/${raw}`, name: display })
  }
  return models
}

export async function detectOpenTerminalIsWindows(config: OpenTerminalConfig): Promise<boolean> {
  try {
    const listing = await listOpenTerminalFiles(config, '.')
    return /^[A-Za-z]:[\\/]/.test(listing.path)
  } catch {
    return false
  }
}

export async function scanOpenTerminalLoopbackServers(
  config: OpenTerminalConfig,
  deviceName: string,
  kinds?: readonly Exclude<LocalProviderKind, 'custom'>[],
  probeJson: typeof defaultLoopbackProbe = defaultLoopbackProbe,
  detectWindows: typeof detectOpenTerminalIsWindows = detectOpenTerminalIsWindows,
): Promise<DiscoveredModelServerEntry[]> {
  const filterSet = kinds && kinds.length > 0 ? new Set(kinds) : null
  const isWindows = await detectWindows(config)
  const hostLabel = `On ${deviceName}`

  const probes: Array<Promise<DiscoveredModelServerEntry | null>> = []

  if (!filterSet || filterSet.has('ollama')) {
    probes.push(
      probeJson(config, 'http://127.0.0.1:11434/api/tags', { isWindows })
        .then((body): DiscoveredModelServerEntry | null => ({
          kind: 'ollama',
          provider: 'ollama',
          label: 'Ollama',
          port: 11434,
          baseUrl: 'http://127.0.0.1:11434',
          models: parseOllamaTags(body),
          source: 'device-loopback',
          hostLabel,
        }))
        .catch(() => null),
    )
  }

  if (!filterSet || filterSet.has('lmstudio')) {
    probes.push(
      probeJson(config, 'http://127.0.0.1:1234/api/v1/models', { isWindows })
        .then((body): DiscoveredModelServerEntry | null => ({
          kind: 'lmstudio',
          provider: 'lmstudio',
          label: 'LM Studio',
          port: 1234,
          baseUrl: 'http://127.0.0.1:1234',
          models: parseLmStudioModels(body),
          source: 'device-loopback',
          hostLabel,
        }))
        .catch(() => null),
    )
  }

  if (!filterSet || filterSet.has('vllm')) {
    probes.push(
      probeJson(config, 'http://127.0.0.1:8000/v1/models', { isWindows })
        .then((body): DiscoveredModelServerEntry | null => {
          const parsed = readOpenAiModels(body, 'custom', 'vllm')
          return {
            kind: 'vllm',
            provider: 'vllm',
            label: 'vLLM',
            port: 8000,
            baseUrl: 'http://127.0.0.1:8000',
            models: parsed.models,
            source: 'device-loopback',
            hostLabel,
          }
        })
        .catch(() => null),
    )
  }

  if (!filterSet || filterSet.has('unsloth')) {
    probes.push(
      probeJson(config, 'http://127.0.0.1:8888/v1/models', { isWindows })
        .then((body): DiscoveredModelServerEntry | null => {
          const parsed = readOpenAiModels(body, 'unsloth', 'unsloth')
          return {
            kind: 'unsloth',
            provider: 'unsloth',
            label: 'Unsloth Studio',
            port: 8888,
            baseUrl: 'http://127.0.0.1:8888',
            models: parsed.models,
            source: 'device-loopback',
            hostLabel,
          }
        })
        .catch(() => null),
    )
  }

  // Full scan (no explicit kinds subset): also probe port 8080 for Basalt / llama.cpp.
  if (filterSet === null) {
    probes.push(
      probeJson(config, `http://127.0.0.1:${OPENAI_COMPAT_SCAN_PORT}/v1/models`, { isWindows })
        .then((body): DiscoveredModelServerEntry | null => {
          const parsed = readOpenAiModels(body, 'custom', 'llamacpp')
          if (parsed.models.length === 0) return null
          const rawLower = JSON.stringify(body).toLowerCase()
          const meta = rawLower.includes('basalt')
            ? { provider: 'basalt', label: 'Basalt' }
            : inferOpenAiCompatServerMeta(parsed.models)
          const reparsed =
            meta.provider === 'llamacpp' ? parsed : readOpenAiModels(body, 'custom', meta.provider)
          return {
            kind: 'custom',
            provider: meta.provider,
            label: meta.label,
            port: OPENAI_COMPAT_SCAN_PORT,
            baseUrl: `http://127.0.0.1:${OPENAI_COMPAT_SCAN_PORT}`,
            models: reparsed.models,
            source: 'device-loopback',
            hostLabel,
          }
        })
        .catch(() => null),
    )
  }

  const settled = await Promise.all(probes)
  return settled.filter((entry): entry is DiscoveredModelServerEntry => entry !== null)
}
