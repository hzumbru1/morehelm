/**
 * OpenAI-compatible port 8080 discovery helpers (Basalt / llama.cpp).
 * Extracted from `local-providers.ts` to keep that module under its size ratchet.
 */
import type { ProviderModel } from '@morehelm/shared'
import type {
  DiscoveredModelServerEntry,
  NetworkScanHost,
  probeLocalEndpoint,
} from './local-providers.js'

/** Extra OpenAI-compatible port probed during full scans (Basalt / llama.cpp). */
export const OPENAI_COMPAT_SCAN_PORT = 8080

export function inferOpenAiCompatServerMeta(
  models: readonly ProviderModel[],
): { provider: string; label: string } {
  const looksLikeBasalt = models.some((m) => {
    const slash = m.id.indexOf('/')
    const unprefixed = slash >= 0 ? m.id.slice(slash + 1) : m.id
    return `${unprefixed} ${m.name ?? ''}`.toLowerCase().includes('basalt')
  })
  return looksLikeBasalt
    ? { provider: 'basalt', label: 'Basalt' }
    : { provider: 'llamacpp', label: 'Basalt / llama.cpp (:8080)' }
}

export async function scanOpenAiCompatPort8080(
  hosts: readonly NetworkScanHost[],
  timeoutMs: number,
  probeFn: typeof probeLocalEndpoint,
  withTimeoutFn: <T>(p: Promise<T>, ms: number, err: Error) => Promise<T>,
  formatBaseUrl: (host: string, port: number) => string,
): Promise<DiscoveredModelServerEntry[]> {
  const settled = await Promise.all(
    hosts.map(async (scanHost): Promise<DiscoveredModelServerEntry | null> => {
      const baseUrl =
        scanHost.source === 'loopback'
          ? `http://127.0.0.1:${OPENAI_COMPAT_SCAN_PORT}`
          : formatBaseUrl(scanHost.host, OPENAI_COMPAT_SCAN_PORT)
      try {
        const probed = await withTimeoutFn(
          probeFn('custom', 'llamacpp', baseUrl, { includeModelProps: true }),
          timeoutMs,
          new Error(`OpenAI-compatible :${OPENAI_COMPAT_SCAN_PORT} did not answer`),
        )
        if (probed.models.length === 0) return null
        const meta = inferOpenAiCompatServerMeta(probed.models)
        const models =
          meta.provider === 'llamacpp'
            ? probed.models
            : probed.models.map((m) => ({
                ...m,
                id: m.id.startsWith('llamacpp/')
                  ? `${meta.provider}/${m.id.slice('llamacpp/'.length)}`
                  : m.id,
              }))
        return {
          kind: 'custom',
          provider: meta.provider,
          label: meta.label,
          port: OPENAI_COMPAT_SCAN_PORT,
          baseUrl,
          models,
          source: scanHost.source,
          hostLabel: scanHost.hostLabel,
        }
      } catch {
        return null
      }
    }),
  )
  return settled.filter((item): item is DiscoveredModelServerEntry => item !== null)
}
