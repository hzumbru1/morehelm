/**
 * Built-in configurable web search types (DuckDuckGo / SearXNG / Brave Search / Tavily).
 */

export type WebSearchProvider = 'disabled' | 'duckduckgo' | 'searxng' | 'brave' | 'tavily'

export interface WebSearchSettingsView {
  provider: WebSearchProvider
  enabled: boolean
  baseUrl: string | null
  hasApiKey: boolean
  updatedAt: string | null
}

export type WebSearchTimeRange = 'day' | 'week' | 'month' | 'year'

export interface WebSearchResultItem {
  title: string
  url: string
  snippet: string
  publishedDate?: string
}

export interface WebSearchResponse {
  provider: Exclude<WebSearchProvider, 'disabled'>
  query: string
  results: WebSearchResultItem[]
}
