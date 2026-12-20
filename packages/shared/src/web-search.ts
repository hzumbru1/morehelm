/**
 * Built-in configurable web search types (SearXNG / Brave Search / Tavily).
 */

export type WebSearchProvider = 'disabled' | 'searxng' | 'brave' | 'tavily'

export interface WebSearchSettingsView {
  provider: WebSearchProvider
  enabled: boolean
  baseUrl: string | null
  hasApiKey: boolean
  updatedAt: string | null
}

export interface WebSearchResultItem {
  title: string
  url: string
  snippet: string
}

export interface WebSearchResponse {
  provider: Exclude<WebSearchProvider, 'disabled'>
  query: string
  results: WebSearchResultItem[]
}
