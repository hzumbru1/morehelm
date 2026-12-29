/**
 * SSRF-guarded HTTP transport and CI check aggregation helpers for SourceControlProvider.
 */
import { ssrfSafeFetch } from '../ssrf.js'
import { HttpError } from '../tenancy.js'
import type {
  CiCheckRun,
  CiChecksSummary,
  SourceControlHttpClient,
} from './types.js'

const SCM_TIMEOUT_MS = 15_000
const SCM_MAX_RESPONSE_BYTES = 1024 * 1024

export const defaultSourceControlHttp: SourceControlHttpClient = async (req) => {
  const allowPrivate = process.env.MOREHELM_ALLOW_PRIVATE_SCM === '1'
  const res = await ssrfSafeFetch(req.url, {
    method: req.method,
    headers: req.headers,
    body: req.body,
    requireHttps: true,
    policy: allowPrivate ? 'private' : 'public',
    timeoutMs: SCM_TIMEOUT_MS,
    maxResponseBytes: SCM_MAX_RESPONSE_BYTES,
    label: 'source control API URL',
  })
  return { status: res.status, body: await res.text() }
}

/** Remove any accidental echo of a credential from upstream error text. */
export function redactSecret(text: string, token: string): string {
  if (!token) return text
  return text.split(token).join('[redacted]')
}

export function parseJsonSafe<T>(body: string, label: string): T {
  try {
    return JSON.parse(body) as T
  } catch {
    throw new HttpError(502, `${label} returned malformed JSON`)
  }
}

export function extractUpstreamMessage(body: string, token: string): string {
  try {
    const parsed = JSON.parse(body) as {
      message?: unknown
      error?: unknown
      errors?: Array<{ message?: unknown } | string>
    }
    const parts: string[] = []
    if (typeof parsed.message === 'string' && parsed.message.trim()) {
      parts.push(parsed.message.trim())
    } else if (typeof parsed.error === 'string' && parsed.error.trim()) {
      parts.push(parsed.error.trim())
    }
    if (Array.isArray(parsed.errors)) {
      for (const item of parsed.errors.slice(0, 3)) {
        if (typeof item === 'string' && item.trim()) parts.push(item.trim())
        else if (item && typeof item === 'object' && typeof item.message === 'string' && item.message.trim()) {
          parts.push(item.message.trim())
        }
      }
    }
    if (parts.length > 0) {
      return redactSecret(parts.join('; '), token).slice(0, 300)
    }
  } catch {
    // Fall through to generic status message.
  }
  return ''
}

export function summarizeCiChecks(checks: CiCheckRun[]): CiChecksSummary {
  let passed = 0
  let failed = 0
  let pending = 0
  for (const c of checks) {
    if (c.conclusion === 'passed') passed += 1
    else if (c.conclusion === 'failed') failed += 1
    else if (c.conclusion === 'pending') pending += 1
  }
  let overall: CiChecksSummary['overall'] = 'none'
  if (failed > 0) overall = 'failed'
  else if (pending > 0) overall = 'pending'
  else if (checks.length > 0) overall = 'passed'

  return {
    overall,
    total: checks.length,
    passed,
    failed,
    pending,
    checks,
  }
}
