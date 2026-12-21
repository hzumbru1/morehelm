import { useCallback, useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { Banner, ButtonGroup, EmptyState, SectionCard, Tag } from '../ui/index.js'

function readCsrfCookie(): string {
  const match = /(?:^|;\s*)overseeker_csrf=([^;]+)/.exec(document.cookie)
  return match?.[1] ? decodeURIComponent(match[1]) : ''
}

async function apiFetch<T = unknown>(url: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method ?? 'GET').toUpperCase()
  const headers: Record<string, string> = {
    accept: 'application/json',
    ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...(method !== 'GET' && method !== 'HEAD' ? { 'x-csrf-token': readCsrfCookie() } : {}),
  }
  const res = await fetch(url, { ...init, method, headers, credentials: 'same-origin' })
  const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string }
  if (!res.ok) {
    throw new Error(data.error ?? data.message ?? `Request failed (${res.status})`)
  }
  return data as T
}

interface OAuthConnectorAppView {
  id: string
  slug: string
  name: string
  provider: 'microsoft' | 'generic'
  authorizationUrl: string
  tokenUrl: string
  clientId: string
  hasClientSecret: boolean
  scopes: string[]
  mcpUrl: string | null
  enabled: boolean
  connection: {
    connected: boolean
    expiresAt?: string | null
    scope?: string | null
    accountLabel?: string | null
    connectedAt?: string | null
  }
}

interface OAuthConnectorsResponse {
  callbackUrl: string
  apps: OAuthConnectorAppView[]
}

export function OAuthConnectorsPanel({ canManageOrg }: { canManageOrg: boolean }) {
  const [data, setData] = useState<OAuthConnectorsResponse | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)

  const [slug, setSlug] = useState('microsoft-365')
  const [name, setName] = useState('Microsoft 365 (Entra ID)')
  const [provider, setProvider] = useState<'microsoft' | 'generic'>('microsoft')
  const [tenantId, setTenantId] = useState('')
  const [authorizationUrl, setAuthorizationUrl] = useState('')
  const [tokenUrl, setTokenUrl] = useState('')
  const [clientId, setClientId] = useState('')
  const [clientSecret, setClientSecret] = useState('')
  const [scopes, setScopes] = useState('offline_access openid profile User.Read Mail.Read')
  const [mcpUrl, setMcpUrl] = useState('')
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    try {
      const res = await apiFetch<OAuthConnectorsResponse>('/api/oauth-connectors')
      setData(res)
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load OAuth connectors')
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const applyEntraPreset = () => {
    const t = tenantId.trim() || 'common'
    setProvider('microsoft')
    setAuthorizationUrl(`https://login.microsoftonline.com/${encodeURIComponent(t)}/oauth2/v2.0/authorize`)
    setTokenUrl(`https://login.microsoftonline.com/${encodeURIComponent(t)}/oauth2/v2.0/token`)
    if (!scopes.trim()) setScopes('offline_access openid profile User.Read Mail.Read')
  }

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault()
    setSaving(true)
    setError('')
    setNotice('')
    try {
      await apiFetch('/api/oauth-connectors/apps', {
        method: 'POST',
        body: JSON.stringify({
          slug: slug.trim(),
          name: name.trim(),
          provider,
          authorizationUrl: authorizationUrl.trim(),
          tokenUrl: tokenUrl.trim(),
          clientId: clientId.trim(),
          ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
          scopes: scopes.trim().split(/\s+/).filter(Boolean),
          ...(mcpUrl.trim() ? { mcpUrl: mcpUrl.trim() } : {}),
          enabled: true,
        }),
      })
      setClientSecret('')
      setNotice('OAuth connector app saved.')
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save OAuth connector app')
    } finally {
      setSaving(false)
    }
  }

  const handleConnect = async (appId: string) => {
    setBusyId(appId)
    setError('')
    try {
      const res = await apiFetch<{ authorizeUrl: string }>(
        `/api/oauth-connectors/apps/${encodeURIComponent(appId)}/connect`,
        { method: 'POST', body: '{}' },
      )
      window.location.assign(res.authorizeUrl)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start OAuth sign-in')
      setBusyId(null)
    }
  }

  const handleDisconnect = async (appId: string) => {
    setBusyId(appId)
    setError('')
    try {
      await apiFetch(`/api/oauth-connectors/apps/${encodeURIComponent(appId)}/connection`, {
        method: 'DELETE',
      })
      setNotice('Disconnected and deleted your stored OAuth tokens.')
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to disconnect')
    } finally {
      setBusyId(null)
    }
  }

  const handleDeleteApp = async (appId: string) => {
    setBusyId(appId)
    setError('')
    try {
      await apiFetch(`/api/oauth-connectors/apps/${encodeURIComponent(appId)}`, {
        method: 'DELETE',
      })
      setNotice('OAuth connector app removed.')
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove app')
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div id="oauth-connectors-section">
    <SectionCard
      title="OAuth Connectors (Org-Managed, Per-User Tokens)"
      ariaLabel="OAuth Connectors"
      description="Admins register an OAuth 2.1 + PKCE app once (Entra ID / Microsoft 365 or any standard provider). Each member connects under their own account; tokens are sealed per user under INSTANCE_SECRET_KEY, invalidated automatically if app endpoints or scopes change, and deleted immediately on disconnect or offboarding."
    >
      <p className="muted small settings-zero-margin">
        <strong>Hub-terminated MCP proxy:</strong> Tokens stay sealed on the hub and never reach
        device processes. Opt in per conversation from the chat Tools menu (or mention{' '}
        <code>@slug</code> in chat). Microsoft Entra apps include built-in Outlook, Calendar, and
        OneDrive Graph tools even without a separate remote MCP URL; write/send actions require
        in-chat approval.
      </p>
      {data?.callbackUrl ? (
        <p className="muted small settings-zero-margin settings-break-all">
          Redirect URI (register this in your IdP / Entra app): <code>{data.callbackUrl}</code>
        </p>
      ) : null}

      {error ? <Banner tone="danger">{error}</Banner> : null}
      {notice ? <Banner tone="ok">{notice}</Banner> : null}

      {data && data.apps.length > 0 ? (
        <ul className="list settings-list-flush">
          {data.apps.map((app) => (
            <li key={app.id} className="settings-item-row">
              <div className="settings-item-main">
                <div className="settings-item-title-row">
                  <strong>{app.name}</strong>
                  <Tag tone="neutral">{app.provider}</Tag>
                  <Tag tone={app.connection.connected ? 'ok' : 'neutral'}>
                    {app.connection.connected ? 'Connected' : 'Not connected'}
                  </Tag>
                </div>
                {app.scopes.length > 0 ? (
                  <div className="muted small">Scopes: {app.scopes.join(', ')}</div>
                ) : null}
                <div className="muted small settings-break-all">
                  Auth: <code>{app.authorizationUrl}</code> · Token: <code>{app.tokenUrl}</code>
                  {app.mcpUrl ? (
                    <>
                      {' '}
                      · MCP: <code>{app.mcpUrl}</code>
                    </>
                  ) : null}
                </div>
              </div>
              <ButtonGroup>
                <button
                  type="button"
                  className="secondary small"
                  disabled={busyId === app.id}
                  onClick={() => void handleConnect(app.id)}
                >
                  {app.connection.connected ? 'Reconnect' : 'Connect'}
                </button>
                {app.connection.connected ? (
                  <button
                    type="button"
                    className="ghost small"
                    disabled={busyId === app.id}
                    onClick={() => void handleDisconnect(app.id)}
                  >
                    Disconnect
                  </button>
                ) : null}
                {canManageOrg ? (
                  <button
                    type="button"
                    className="ghost danger small"
                    disabled={busyId === app.id}
                    onClick={() => void handleDeleteApp(app.id)}
                  >
                    Remove app
                  </button>
                ) : null}
              </ButtonGroup>
            </li>
          ))}
        </ul>
      ) : data ? (
        <EmptyState
          title="No OAuth connector apps configured yet"
          description="Register an OAuth 2.1 + PKCE app below so members can connect their own accounts."
        />
      ) : null}

      {canManageOrg ? (
        <form className="member-form" onSubmit={(e) => void handleCreate(e)}>
          <div className="field field-wide">
            <strong>Add OAuth Connector App</strong>
          </div>
          <div className="field field-wide">
            <div className="settings-inline-row-end">
              <div className="field settings-grow">
                <label htmlFor="oauth-tenant">Entra Tenant ID (optional)</label>
                <input
                  id="oauth-tenant"
                  value={tenantId}
                  onChange={(e) => setTenantId(e.target.value)}
                  placeholder="common or tenant GUID"
                />
              </div>
              <button type="button" className="ghost" onClick={applyEntraPreset}>
                Fill Entra ID URLs
              </button>
            </div>
          </div>
          <div className="field">
            <label htmlFor="oauth-slug">Slug</label>
            <input id="oauth-slug" value={slug} onChange={(e) => setSlug(e.target.value)} required />
          </div>
          <div className="field">
            <label htmlFor="oauth-name">Display name</label>
            <input id="oauth-name" value={name} onChange={(e) => setName(e.target.value)} required />
          </div>
          <div className="field">
            <label htmlFor="oauth-provider">Provider</label>
            <select
              id="oauth-provider"
              value={provider}
              onChange={(e) => setProvider(e.target.value as 'microsoft' | 'generic')}
            >
              <option value="microsoft">Microsoft Entra ID</option>
              <option value="generic">Generic OAuth 2.1 + PKCE</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="oauth-auth-url">Authorization URL</label>
            <input
              id="oauth-auth-url"
              type="url"
              value={authorizationUrl}
              onChange={(e) => setAuthorizationUrl(e.target.value)}
              placeholder="https://login.microsoftonline.com/<tenant>/oauth2/v2.0/authorize"
              required
            />
          </div>
          <div className="field">
            <label htmlFor="oauth-token-url">Token URL</label>
            <input
              id="oauth-token-url"
              type="url"
              value={tokenUrl}
              onChange={(e) => setTokenUrl(e.target.value)}
              placeholder="https://login.microsoftonline.com/<tenant>/oauth2/v2.0/token"
              required
            />
          </div>
          <div className="field">
            <label htmlFor="oauth-client-id">Client ID</label>
            <input
              id="oauth-client-id"
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              required
            />
          </div>
          <div className="field">
            <label htmlFor="oauth-client-secret">Client Secret (optional for public PKCE apps, write-only)</label>
            <input
              id="oauth-client-secret"
              type="password"
              autoComplete="new-password"
              value={clientSecret}
              onChange={(e) => setClientSecret(e.target.value)}
              placeholder="Sealed under INSTANCE_SECRET_KEY"
            />
          </div>
          <div className="field">
            <label htmlFor="oauth-scopes">Scopes (space-separated)</label>
            <input
              id="oauth-scopes"
              value={scopes}
              onChange={(e) => setScopes(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="oauth-mcp-url">Remote MCP URL (optional)</label>
            <input
              id="oauth-mcp-url"
              type="url"
              value={mcpUrl}
              onChange={(e) => setMcpUrl(e.target.value)}
              placeholder="https://mcp.example.com"
            />
          </div>
          <div className="member-form-actions">
            <button type="submit" className="primary" disabled={saving}>
              {saving ? 'Saving…' : 'Save OAuth app'}
            </button>
          </div>
        </form>
      ) : null}
    </SectionCard>
    </div>
  )
}
