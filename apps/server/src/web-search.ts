/**
 * Configurable built-in web search (SearXNG, Brave Search, Tavily).
 *
 * Disabled by default. Reuses AEAD `sealProviderCredential` /
 * `openProviderCredential` and `normalizeLocalProviderBaseUrl`.
 * Uses bounded timeout and `redirect: 'manual'` so API keys cannot leak.
 */
import type {
  WebSearchProvider,
  WebSearchResponse,
  WebSearchResultItem,
  WebSearchSettingsView,
  WebSearchTimeRange,
} from '@morehelm/shared'
import { withTransaction, type Db } from './db.js'
import { normalizeLocalProviderBaseUrl } from './local-providers.js'
import { providerCredentialAad, sealProviderCredential } from './providers.js'
import { decryptInstanceSecret, resolveInstanceSecretKey } from './settings.js'
import { ssrfSafeFetch, validateOutboundUrl } from './ssrf.js'
import { BadRequestError } from './tenancy.js'
import { executeDuckDuckGoSearch } from './web-search-ddg.js'

export const WEB_SEARCH_TIMEOUT_MS = 8_000
export const WEB_SEARCH_MAX_RESULTS = 10
export const WEB_SEARCH_MAX_RESPONSE_BYTES = 1024 * 1024
export const WEB_SEARCH_DAILY_QUOTA_ENV = 'MOREHELM_WEB_SEARCH_DAILY_QUOTA'
export const DEFAULT_WEB_SEARCH_DAILY_QUOTA = 100
export const WEB_SEARCH_ORG_DAILY_QUOTA_ENV = 'MOREHELM_WEB_SEARCH_ORG_DAILY_QUOTA'
export const DEFAULT_WEB_SEARCH_ORG_DAILY_QUOTA = 500
const WEB_SEARCH_QUOTA_RETENTION_DAYS = 7

function resolvePositiveIntQuota(
  env: NodeJS.ProcessEnv,
  envKey: string,
  fallback: number,
): number {
  const raw = env[envKey]?.trim()
  if (!raw || !/^\d+$/.test(raw)) return fallback
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isSafeInteger(parsed) || parsed < 1) return fallback
  return parsed
}

function resolveWebSearchDailyQuota(env: NodeJS.ProcessEnv = process.env): number {
  return resolvePositiveIntQuota(env, WEB_SEARCH_DAILY_QUOTA_ENV, DEFAULT_WEB_SEARCH_DAILY_QUOTA)
}

function resolveWebSearchOrgDailyQuota(env: NodeJS.ProcessEnv = process.env): number {
  return resolvePositiveIntQuota(
    env,
    WEB_SEARCH_ORG_DAILY_QUOTA_ENV,
    DEFAULT_WEB_SEARCH_ORG_DAILY_QUOTA,
  )
}

function utcDateKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10)
}

function quotaPruneCutoffDayKey(now: Date = new Date()): string {
  return new Date(now.getTime() - WEB_SEARCH_QUOTA_RETENTION_DAYS * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10)
}

export interface WebSearchQuotaDecision {
  allowed: boolean
  remaining: number
  limit: number
  dayKey: string
  scope?: 'user' | 'org'
}

/**
 * Durable, multi-replica atomic per-user and org-wide daily web-search quota
 * check (schema v51). Also opportunistically prunes counter rows older than
 * 7 days so the table stays bounded.
 */
export async function checkAndConsumeWebSearchQuotaDb(
  db: Db,
  orgId: string,
  userId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<WebSearchQuotaDecision> {
  const userLimit = resolveWebSearchDailyQuota(env)
  const orgLimit = resolveWebSearchOrgDailyQuota(env)
  const nowDate = new Date()
  const dayKey = utcDateKey(nowDate)
  const now = nowDate.toISOString()
  const pruneCutoff = quotaPruneCutoffDayKey(nowDate)

  // Opportunistically prune stale counter rows older than 7 days.
  await db.run(`DELETE FROM web_search_daily_quotas WHERE day_key < $1`, [pruneCutoff])

  return withTransaction(db, async (tx) => {
    // Serialize per-(org, day) quota accounting so concurrent users in the
    // same org cannot race past the org-wide daily ceiling.
    await tx.get('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `web-search-quota:${orgId}:${dayKey}`,
    ])
    const orgRow = await tx.get<{ total: string | number }>(
      `SELECT COALESCE(SUM(count), 0) AS total
         FROM web_search_daily_quotas
        WHERE org_id = $1 AND day_key = $2`,
      [orgId, dayKey],
    )
    const orgUsed = Number(orgRow?.total ?? 0)
    if (orgUsed >= orgLimit) {
      return { allowed: false, remaining: 0, limit: orgLimit, dayKey, scope: 'org' as const }
    }
    const row = await tx.get<{ count: number }>(
      `INSERT INTO web_search_daily_quotas (org_id, user_id, day_key, count, updated_at)
       VALUES ($1, $2, $3, 1, $4)
       ON CONFLICT (org_id, user_id, day_key) DO UPDATE
         SET count = web_search_daily_quotas.count + 1,
             updated_at = EXCLUDED.updated_at
         WHERE web_search_daily_quotas.count < $5
       RETURNING count`,
      [orgId, userId, dayKey, now, userLimit],
    )
    if (!row) {
      return { allowed: false, remaining: 0, limit: userLimit, dayKey, scope: 'user' as const }
    }
    const userUsed = Number(row.count)
    const userRemaining = Math.max(0, userLimit - userUsed)
    const orgRemaining = Math.max(0, orgLimit - (orgUsed + 1))
    return {
      allowed: true,
      remaining: Math.min(userRemaining, orgRemaining),
      limit: Math.min(userLimit, orgLimit),
      dayKey,
    }
  })
}

/**
 * Refund one previously consumed daily web-search quota slot (e.g. when the
 * upstream search provider errors or times out). Clamped at zero.
 */
export async function refundWebSearchQuotaDb(
  db: Db,
  orgId: string,
  userId: string,
  dayKey: string = utcDateKey(),
): Promise<void> {
  const now = new Date().toISOString()
  await withTransaction(db, async (tx) => {
    await tx.get('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `web-search-quota:${orgId}:${dayKey}`,
    ])
    await tx.run(
      `UPDATE web_search_daily_quotas
          SET count = GREATEST(count - 1, 0),
              updated_at = $4
        WHERE org_id = $1 AND user_id = $2 AND day_key = $3 AND count > 0`,
      [orgId, userId, dayKey, now],
    )
  })
}

export interface WebSearchSettingsRow {
  org_id: string
  provider: string
  base_url: string | null
  api_key_ciphertext: string | null
  updated_at: string
}

export function isWebSearchProvider(value: unknown): value is WebSearchProvider {
  return (
    value === 'disabled' ||
    value === 'duckduckgo' ||
    value === 'searxng' ||
    value === 'brave' ||
    value === 'tavily'
  )
}

export function rowToWebSearchView(row: WebSearchSettingsRow | undefined): WebSearchSettingsView {
  if (!row || !isWebSearchProvider(row.provider)) {
    return {
      provider: 'disabled',
      enabled: false,
      baseUrl: null,
      hasApiKey: false,
      updatedAt: null,
    }
  }
  return {
    provider: row.provider,
    enabled: row.provider !== 'disabled',
    baseUrl: row.base_url,
    hasApiKey: row.api_key_ciphertext !== null,
    updatedAt: row.updated_at,
  }
}

export function validateWebSearchBaseUrl(raw: string): string {
  const normalized = normalizeLocalProviderBaseUrl(raw)
  if (!normalized) {
    throw new BadRequestError('baseUrl must be a valid http:// or https:// URL without embedded credentials')
  }
  return normalized
}

export function webSearchKeyAad(orgId: string): string {
  return providerCredentialAad({ orgId, provider: 'web-search', envVar: 'API_KEY' })
}

export function sealWebSearchKey(secret: string, orgId: string): string {
  if (secret.length > 512) throw new BadRequestError('apiKey must be at most 512 characters')
  return sealProviderCredential(secret, { orgId, provider: 'web-search', envVar: 'API_KEY' })
}

export function openWebSearchKey(
  row: WebSearchSettingsRow,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (!row.api_key_ciphertext) return null
  const key = resolveInstanceSecretKey(env)
  if (!key) return null
  try {
    // Strictly v2 AAD-bound (decryptInstanceSecret refuses v1 when aad is provided).
    return decryptInstanceSecret(row.api_key_ciphertext, key, webSearchKeyAad(row.org_id))
  } catch {
    return null
  }
}

export async function loadWebSearchSettingsRow(
  db: Db,
  orgId: string,
): Promise<WebSearchSettingsRow | undefined> {
  return db.get<WebSearchSettingsRow>(
    `SELECT org_id, provider, base_url, api_key_ciphertext, updated_at
       FROM web_search_settings
      WHERE org_id = $1`,
    [orgId],
  )
}

function safeStr(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function clampResults(items: WebSearchResultItem[], limit: number): WebSearchResultItem[] {
  return items
    .filter((i) => typeof i.url === 'string' && (i.url.startsWith('http://') || i.url.startsWith('https://')))
    .slice(0, limit)
}

const VALID_TIME_RANGES: ReadonlySet<string> = new Set<WebSearchTimeRange>([
  'day',
  'week',
  'month',
  'year',
])

const BRAVE_FRESHNESS_BY_RANGE: Record<WebSearchTimeRange, string> = {
  day: 'pd',
  week: 'pw',
  month: 'pm',
  year: 'py',
}

export function parseWebSearchTimeRange(raw: unknown): WebSearchTimeRange | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw !== 'string') {
    throw new BadRequestError('timeRange must be one of: day, week, month, year')
  }
  const normalized = raw.trim().toLowerCase()
  if (!VALID_TIME_RANGES.has(normalized)) {
    throw new BadRequestError('timeRange must be one of: day, week, month, year')
  }
  return normalized as WebSearchTimeRange
}

function extractPublishedDate(rec: Record<string, unknown>): string | undefined {
  for (const field of ['publishedDate', 'published_date', 'page_age', 'age']) {
    const val = safeStr(rec[field])
    if (val) return val.slice(0, 64)
  }
  return undefined
}

function normalizeSearchItems(
  rawResults: unknown,
  snippetField: 'content' | 'description',
  limit: number,
): WebSearchResultItem[] {
  if (!Array.isArray(rawResults)) return []
  const items: WebSearchResultItem[] = []
  for (const item of rawResults) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const url = safeStr(rec.url)
    const title = (safeStr(rec.title) || url).slice(0, 200)
    const snippet = safeStr(rec[snippetField]).slice(0, 400)
    const publishedDate = extractPublishedDate(rec)
    items.push(publishedDate ? { title, url, snippet, publishedDate } : { title, url, snippet })
  }
  return clampResults(items, limit)
}

export async function executeWebSearch(
  row: WebSearchSettingsRow,
  query: string,
  limit = 6,
  fetchFn?: typeof fetch,
  timeRange?: WebSearchTimeRange,
): Promise<WebSearchResponse> {
  const cappedLimit = Math.max(1, Math.min(limit, WEB_SEARCH_MAX_RESULTS))
  const apiKey = openWebSearchKey(row)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), WEB_SEARCH_TIMEOUT_MS)
  timer.unref?.()

  try {
    if (row.provider === 'duckduckgo') {
      return await executeDuckDuckGoSearch({
        query,
        limit: cappedLimit,
        ...(timeRange ? { timeRange } : {}),
        signal: controller.signal,
        timeoutMs: WEB_SEARCH_TIMEOUT_MS,
        maxResponseBytes: WEB_SEARCH_MAX_RESPONSE_BYTES,
        ...(fetchFn ? { fetchFn } : {}),
      })
    }

    if (row.provider === 'searxng') {
      if (!row.base_url) throw new BadRequestError('SearXNG base URL is not configured')
      const cleanBaseUrl = validateWebSearchBaseUrl(row.base_url)
      const rangeParam = timeRange ? `&time_range=${encodeURIComponent(timeRange)}` : ''
      const target = `${cleanBaseUrl}/search?q=${encodeURIComponent(query)}&format=json${rangeParam}`
      const validated = await validateOutboundUrl(target, {
        policy: 'device',
        resolveDns: true,
        failOnDnsError: true,
        label: 'SearXNG base URL',
      })
      const headers: Record<string, string> = { accept: 'application/json' }
      if (apiKey) headers.authorization = `Bearer ${apiKey}`
      const res = fetchFn
        ? await fetchFn(validated.normalizedUrl, {
            method: 'GET',
            headers,
            redirect: 'manual',
            signal: controller.signal,
          })
        : await ssrfSafeFetch(validated.normalizedUrl, {
            method: 'GET',
            headers,
            signal: controller.signal,
            timeoutMs: WEB_SEARCH_TIMEOUT_MS,
            policy: 'device',
            validated,
            label: 'SearXNG base URL',
            maxResponseBytes: WEB_SEARCH_MAX_RESPONSE_BYTES,
          })
      if (res.status >= 300 && res.status < 400) {
        throw new Error(`SearXNG redirected (HTTP ${res.status})`)
      }
      if (!res.ok) throw new Error(`SearXNG answered HTTP ${res.status}`)
      const json = (await res.json()) as { results?: unknown }
      const results = normalizeSearchItems(json?.results, 'content', cappedLimit)
      return { provider: 'searxng', query, results }
    }

    if (row.provider === 'brave') {
      if (!apiKey) throw new BadRequestError('Brave Search API key is not configured')
      const freshnessParam = timeRange ? `&freshness=${BRAVE_FRESHNESS_BY_RANGE[timeRange]}` : ''
      const target = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${cappedLimit}${freshnessParam}`
      const headers = { accept: 'application/json', 'x-subscription-token': apiKey }
      const res = fetchFn
        ? await fetchFn(target, {
            method: 'GET',
            headers,
            redirect: 'manual',
            signal: controller.signal,
          })
        : await ssrfSafeFetch(target, {
            method: 'GET',
            headers,
            signal: controller.signal,
            timeoutMs: WEB_SEARCH_TIMEOUT_MS,
            allowPrivate: false,
            label: 'Brave Search URL',
            maxResponseBytes: WEB_SEARCH_MAX_RESPONSE_BYTES,
          })
      if (res.status >= 300 && res.status < 400) {
        throw new Error(`Brave Search redirected (HTTP ${res.status})`)
      }
      if (!res.ok) throw new Error(`Brave Search answered HTTP ${res.status}`)
      const json = (await res.json()) as { web?: { results?: unknown } }
      const results = normalizeSearchItems(json?.web?.results, 'description', cappedLimit)
      return { provider: 'brave', query, results }
    }

    if (row.provider === 'tavily') {
      if (!apiKey) throw new BadRequestError('Tavily API key is not configured')
      const target = 'https://api.tavily.com/search'
      const headers = { 'content-type': 'application/json' }
      const body = JSON.stringify({
        api_key: apiKey,
        query,
        max_results: cappedLimit,
        ...(timeRange ? { time_range: timeRange } : {}),
      })
      const res = fetchFn
        ? await fetchFn(target, {
            method: 'POST',
            headers,
            redirect: 'manual',
            signal: controller.signal,
            body,
          })
        : await ssrfSafeFetch(target, {
            method: 'POST',
            headers,
            body,
            signal: controller.signal,
            timeoutMs: WEB_SEARCH_TIMEOUT_MS,
            allowPrivate: false,
            label: 'Tavily URL',
            maxResponseBytes: WEB_SEARCH_MAX_RESPONSE_BYTES,
          })
      if (res.status >= 300 && res.status < 400) {
        throw new Error(`Tavily redirected (HTTP ${res.status})`)
      }
      if (!res.ok) throw new Error(`Tavily answered HTTP ${res.status}`)
      const json = (await res.json()) as { results?: unknown }
      const results = normalizeSearchItems(json?.results, 'content', cappedLimit)
      return { provider: 'tavily', query, results }
    }

    throw new BadRequestError('web search is not configured')
  } finally {
    clearTimeout(timer)
  }
}
