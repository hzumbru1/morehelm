/**
 * Zero-key built-in DuckDuckGo HTML web search backend.
 *
 * Queries `https://html.duckduckgo.com/html/` through `ssrfSafeFetch` with
 * bounded response size and timeout, unwraps `/l/?uddg=` redirect links, and
 * surfaces rate-limit / bot-challenge responses cleanly without bypassing them.
 */
import type { WebSearchResponse, WebSearchResultItem, WebSearchTimeRange } from '@morehelm/shared'
import { ssrfSafeFetch } from './ssrf.js'

const DDG_HTML_URL = 'https://html.duckduckgo.com/html/'
const DDG_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const DDG_DF_BY_RANGE: Record<WebSearchTimeRange, string> = {
  day: 'd',
  week: 'w',
  month: 'm',
  year: 'y',
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(?:#(\d{1,7})|#x([0-9a-fA-F]{1,6})|([a-zA-Z]{2,8}));/g, (match, dec, hex, named) => {
    if (dec) {
      const code = Number.parseInt(dec, 10)
      return code >= 0x20 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    }
    if (hex) {
      const code = Number.parseInt(hex, 16)
      return code >= 0x20 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    }
    return NAMED_ENTITIES[String(named).toLowerCase()] ?? match
  })
}

function stripTagsAndNormalize(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]{0,400}>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

/** Extract a safe http(s) destination URL from a DuckDuckGo result href. */
export function unwrapDuckDuckGoUrl(rawHref: string): string | null {
  const decoded = decodeHtmlEntities(rawHref).trim()
  if (!decoded) return null
  const normalized = decoded.startsWith('//')
    ? `https:${decoded}`
    : decoded.startsWith('/')
      ? `https://duckduckgo.com${decoded}`
      : decoded
  let parsed: URL
  try {
    parsed = new URL(normalized)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  const host = parsed.hostname.toLowerCase()
  if (host === 'duckduckgo.com' || host.endsWith('.duckduckgo.com')) {
    if (parsed.pathname.startsWith('/l/')) {
      const uddg = parsed.searchParams.get('uddg')
      if (!uddg) return null
      try {
        const target = new URL(uddg)
        if (target.protocol !== 'http:' && target.protocol !== 'https:') return null
        return target.toString()
      } catch {
        return null
      }
    }
    // Skip DuckDuckGo ad/internal redirect URLs (e.g. /y.js).
    return null
  }
  return parsed.toString()
}

export function isDuckDuckGoChallengeHtml(html: string): boolean {
  const lower = html.toLowerCase()
  return (
    lower.includes('anomaly-modal') ||
    lower.includes('challenge-form') ||
    lower.includes('bots use duckduckgo') ||
    lower.includes('please complete the following challenge')
  )
}

/** Parse DuckDuckGo HTML search result blocks into bounded WebSearchResultItem entries. */
export function parseDuckDuckGoHtmlResults(html: string, limit: number): WebSearchResultItem[] {
  const anchorRe = /<a\b[^>]{0,500}\bclass="[^"]{0,120}\bresult__a\b[^"]{0,120}"[^>]{0,500}>([\s\S]{0,600}?)<\/a>/gi
  const hrefRe = /\bhref="([^"]{1,2048})"/i
  const snippetRe =
    /<(?:a|div|span)\b[^>]{0,400}\bclass="[^"]{0,120}\bresult__snippet\b[^"]{0,120}"[^>]{0,400}>([\s\S]{0,1600}?)<\/(?:a|div|span)>/i

  const matches: Array<{ index: number; endIndex: number; tag: string; inner: string }> = []
  let m: RegExpExecArray | null
  while ((m = anchorRe.exec(html)) !== null && matches.length < limit * 3) {
    matches.push({ index: m.index, endIndex: anchorRe.lastIndex, tag: m[0], inner: m[1] ?? '' })
  }

  const seen = new Set<string>()
  const items: WebSearchResultItem[] = []
  for (let i = 0; i < matches.length && items.length < limit; i += 1) {
    const cur = matches[i]!
    const hrefMatch = hrefRe.exec(cur.tag)
    const url = hrefMatch?.[1] ? unwrapDuckDuckGoUrl(hrefMatch[1]) : null
    if (!url || seen.has(url)) continue
    seen.add(url)

    const title = (stripTagsAndNormalize(cur.inner) || url).slice(0, 200)
    const nextStart = matches[i + 1]?.index ?? Math.min(html.length, cur.endIndex + 2500)
    const chunk = html.slice(cur.endIndex, Math.min(nextStart, cur.endIndex + 2500))
    const snippetMatch = snippetRe.exec(chunk)
    const snippet = snippetMatch?.[1] ? stripTagsAndNormalize(snippetMatch[1]).slice(0, 400) : ''
    items.push({ title, url, snippet })
  }
  return items
}

export async function executeDuckDuckGoSearch(input: {
  query: string
  limit: number
  timeRange?: WebSearchTimeRange
  signal: AbortSignal
  timeoutMs: number
  maxResponseBytes: number
  fetchFn?: typeof fetch
}): Promise<WebSearchResponse> {
  const form = new URLSearchParams({ q: input.query })
  if (input.timeRange) form.set('df', DDG_DF_BY_RANGE[input.timeRange])
  const body = form.toString()
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
    accept: 'text/html,application/xhtml+xml',
    'accept-language': 'en-US,en;q=0.9',
    'user-agent': DDG_USER_AGENT,
  }
  const res = input.fetchFn
    ? await input.fetchFn(DDG_HTML_URL, {
        method: 'POST',
        headers,
        body,
        redirect: 'manual',
        signal: input.signal,
      })
    : await ssrfSafeFetch(DDG_HTML_URL, {
        method: 'POST',
        headers,
        body,
        signal: input.signal,
        timeoutMs: input.timeoutMs,
        allowPrivate: false,
        label: 'DuckDuckGo Search URL',
        maxResponseBytes: input.maxResponseBytes,
      })

  if (res.status === 202 || res.status === 403 || res.status === 429) {
    throw new Error(
      'DuckDuckGo rate-limited this request; retry shortly or switch to SearXNG, Brave Search, or Tavily',
    )
  }
  if (res.status >= 300 && res.status < 400) {
    throw new Error(`DuckDuckGo redirected (HTTP ${res.status})`)
  }
  if (!res.ok) {
    throw new Error(`DuckDuckGo answered HTTP ${res.status}`)
  }
  const html = await res.text()
  if (isDuckDuckGoChallengeHtml(html)) {
    throw new Error(
      'DuckDuckGo rate-limited this request; retry shortly or switch to SearXNG, Brave Search, or Tavily',
    )
  }
  const results = parseDuckDuckGoHtmlResults(html, input.limit)
  return { provider: 'duckduckgo', query: input.query, results }
}
