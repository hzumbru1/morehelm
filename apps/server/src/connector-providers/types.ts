/**
 * Shared types and SSRF-pinned HTTP helpers for native first-party hub OAuth
 * connector providers.
 *
 * Security invariants:
 * - Every outbound request uses `ssrfSafeFetch` (public policy, pinned DNS,
 *   `redirect: 'manual'`, bounded response bytes).
 * - Redirect responses (3xx) are always refused so bearer tokens never leak
 *   across hosts.
 * - Error messages never echo Authorization headers or raw upstream secrets.
 */
import type { NativeOAuthConnectorProvider } from '@overseeker/shared'
import { ssrfSafeFetch, type DnsLookupFn } from '../ssrf.js'

export const CONNECTOR_MAX_RESPONSE_BYTES = 512 * 1024
export const CONNECTOR_FETCH_TIMEOUT_MS = 20_000

export interface NativeConnectorToolDefinition {
  name: string
  description: string
  access: 'read' | 'write'
  inputSchema: Record<string, unknown>
}

export interface NativeConnectorCallContext {
  accessToken: string
  tokenType: string
  fetchFn?: typeof fetch
  lookup?: DnsLookupFn
}

export interface NativeConnectorProviderModule {
  provider: NativeOAuthConnectorProvider
  label: string
  tools: readonly NativeConnectorToolDefinition[]
  callTool(
    ctx: NativeConnectorCallContext,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<unknown>
}

export function clampLimit(raw: unknown, fallback: number, max = 25): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  return Math.max(1, Math.min(max, Math.trunc(raw)))
}

/** Strict email validation with no whitespace or header-injection control chars. */
export function isSafeEmailAddress(raw: string): boolean {
  if (!raw || raw.length > 254) return false
  if (/[\s\x00-\x1f\x7f<>]/.test(raw)) return false
  const at = raw.indexOf('@')
  if (at <= 0 || at !== raw.lastIndexOf('@') || at >= raw.length - 1) return false
  const domain = raw.slice(at + 1)
  return domain.includes('.') && !domain.startsWith('.') && !domain.endsWith('.')
}

/** Ensure a single-line header/title value contains no CR/LF/NUL control chars. */
export function hasControlChars(value: string): boolean {
  return /[\r\n\x00-\x1f\x7f]/.test(value)
}

export async function connectorFetchJson(
  url: string,
  init: {
    method: 'GET' | 'POST'
    headers: Record<string, string>
    body?: string
    label: string
  },
  ctx: Pick<NativeConnectorCallContext, 'fetchFn' | 'lookup'>,
): Promise<{ status: number; ok: boolean; json: unknown }> {
  const res = ctx.fetchFn
    ? await ctx.fetchFn(url, {
        method: init.method,
        headers: init.headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
        redirect: 'manual',
      })
    : await ssrfSafeFetch(url, {
        method: init.method,
        headers: init.headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
        policy: 'public',
        label: init.label,
        timeoutMs: CONNECTOR_FETCH_TIMEOUT_MS,
        maxResponseBytes: CONNECTOR_MAX_RESPONSE_BYTES,
        ...(ctx.lookup ? { lookup: ctx.lookup } : {}),
      })

  if (res.status >= 300 && res.status < 400) {
    throw new Error(`${init.label} unexpectedly redirected (HTTP ${res.status}); redirects are refused`)
  }
  const text = await res.text()
  if (Buffer.byteLength(text, 'utf8') > CONNECTOR_MAX_RESPONSE_BYTES) {
    throw new Error(`${init.label} response exceeded size limit`)
  }
  let json: unknown = null
  if (text.trim()) {
    try {
      json = JSON.parse(text)
    } catch {
      json = { raw: text.slice(0, 1000) }
    }
  }
  return { status: res.status, ok: res.ok, json }
}
