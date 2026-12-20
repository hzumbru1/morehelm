import { useEffect, useState } from 'react'
import { safeHttpUrl, type WebSearchProvider, type WebSearchResultItem, type WebSearchSettingsView } from '@overseeker/shared'
import {
  errorMessage,
  getWebSearchSettings,
  runWebSearch,
  saveWebSearchSettings,
} from '../api.js'
import { Banner, EmptyState } from '../ui/index.js'

export interface WebSearchPanelProps {
  canManageOrg: boolean
}

export function WebSearchPanel({ canManageOrg }: WebSearchPanelProps) {
  const [settings, setSettings] = useState<WebSearchSettingsView | null>(null)
  const [provider, setProvider] = useState<WebSearchProvider>('disabled')
  const [baseUrl, setBaseUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [testQuery, setTestQuery] = useState('')
  const [results, setResults] = useState<WebSearchResultItem[] | null>(null)
  const [busy, setBusy] = useState<'save' | 'test' | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    let cancelled = false
    void getWebSearchSettings()
      .then((res) => {
        if (cancelled) return
        setSettings(res)
        setProvider(res.provider)
        setBaseUrl(res.baseUrl ?? '')
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err))
      })
    return () => {
      cancelled = true
    }
  }, [])

  async function handleSave() {
    setBusy('save')
    setError('')
    setNotice('')
    try {
      const payload: { provider: WebSearchProvider; baseUrl?: string | null; apiKey?: string | null } = {
        provider,
        baseUrl: baseUrl.trim() || null,
      }
      if (apiKey.trim().length > 0) payload.apiKey = apiKey.trim()
      const saved = await saveWebSearchSettings(payload)
      setSettings(saved)
      setApiKey('')
      setNotice(`Web search saved (${saved.provider}).`)
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(null)
      setApiKey('')
    }
  }

  async function handleTest() {
    if (!testQuery.trim()) return
    setBusy('test')
    setError('')
    setResults(null)
    try {
      const res = await runWebSearch(testQuery.trim(), 5)
      setResults(res.results)
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="web-search-panel">
      <div>
        <strong>Built-in web search</strong>
        <p className="muted small web-search-desc">
          Disabled by default. Supports self-hosted <strong>SearXNG</strong> (no key needed),{' '}
          <strong>Brave Search</strong>, or <strong>Tavily</strong>. API keys are sealed at rest
          and raw queries are never written to the audit log. Search queries leave the hub to the
          configured provider. A durable per-user daily quota is enforced
          (<code>OVERSEEKER_WEB_SEARCH_DAILY_QUOTA</code>, default 100 searches/day).
        </p>
      </div>

      {error ? (
        <Banner tone="danger" role="alert">
          {error}
        </Banner>
      ) : null}
      {notice ? (
        <Banner tone="ok" role="status">
          {notice}
        </Banner>
      ) : null}

      {canManageOrg ? (
        <div className="web-search-group">
          <div className="web-search-controls">
            <select
              aria-label="Web search provider"
              value={provider}
              onChange={(e) => setProvider(e.target.value as WebSearchProvider)}
            >
              <option value="disabled">Disabled</option>
              <option value="searxng">SearXNG (self-hosted)</option>
              <option value="brave">Brave Search API</option>
              <option value="tavily">Tavily API</option>
            </select>
            {provider === 'searxng' ? (
              <input
                type="url"
                className="web-search-input"
                aria-label="SearXNG base URL"
                placeholder="http://127.0.0.1:8088"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
              />
            ) : null}
            {provider !== 'disabled' ? (
              <input
                type="password"
                aria-label="Web search API key (write-only)"
                placeholder={
                  settings?.hasApiKey
                    ? 'Key saved (leave blank to keep)'
                    : provider === 'searxng'
                      ? 'Optional Bearer token'
                      : 'API key (write-only)'
                }
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                autoComplete="off"
              />
            ) : null}
            <button
              type="button"
              className="primary"
              disabled={busy !== null}
              onClick={() => void handleSave()}
            >
              {busy === 'save' ? 'Saving…' : 'Save search settings'}
            </button>
          </div>
        </div>
      ) : (
        <p className="muted small web-search-status">
          Status: {settings?.enabled ? `Enabled (${settings.provider})` : 'Disabled'}
        </p>
      )}

      {settings?.enabled ? (
        <div className="web-search-group">
          <div className="web-search-controls">
            <input
              type="search"
              className="web-search-input"
              aria-label="Test web search query"
              placeholder="Test search query…"
              value={testQuery}
              onChange={(e) => setTestQuery(e.target.value)}
            />
            <button
              type="button"
              className="secondary"
              disabled={busy !== null || !testQuery.trim()}
              onClick={() => void handleTest()}
            >
              {busy === 'test' ? 'Searching…' : 'Test search'}
            </button>
          </div>
          {results ? (
            <div className="web-search-results">
              {results.length === 0 ? (
                <EmptyState title="No results returned" className="compact-empty" />
              ) : (
                results.map((r) => {
                  const safeUrl = safeHttpUrl(r.url)
                  return (
                    <div key={r.url} className="small">
                      {safeUrl ? (
                        <a href={safeUrl} target="_blank" rel="noopener noreferrer">
                          {r.title || r.url}
                        </a>
                      ) : (
                        <span>{r.title || r.url}</span>
                      )}
                      {r.snippet ? <div className="muted small">{r.snippet}</div> : null}
                    </div>
                  )
                })
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
