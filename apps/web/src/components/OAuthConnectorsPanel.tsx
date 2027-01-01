import { useCallback, useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import {
  OAUTH_CONNECTOR_PRESETS,
  findOAuthConnectorPreset,
  isNativeOAuthConnectorProvider,
  type OAuthConnectorPreset,
  type OAuthConnectorProvider,
} from '@morehelm/shared'
import {
  ONE_CLICK_MCP_PRESETS,
  buildOAuthSetupLink,
  extractRegisteredConnectorResult,
  hasOneClickDcrAlternative,
  normalizeMcpUrlKey,
  validateCustomMcpUrl,
  type OneClickMcpPreset,
} from '../oauth-setup-links.js'
import {
  Banner,
  Button,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuSeparator,
  EmptyState,
  Icon,
  Input,
  SectionCard,
  SettingsItemRow,
  StatusDot,
  Tag,
} from '../ui/index.js'
import { BrandIcon } from './BrandIcon.js'
import { CopyButton } from './CopyButton.js'
import {
  GitHubDeviceFlowDialog,
  oauthConnectorApiFetch as apiFetch,
  startGitHubDeviceFlowApi,
  type GitHubDeviceFlowState,
} from './GitHubDeviceFlowDialog.js'
import { Hint } from './Hint.js'

interface OAuthConnectorAppView {
  id: string
  slug: string
  name: string
  provider: OAuthConnectorProvider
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
  githubDeviceClientConfigured?: boolean
  apps: OAuthConnectorAppView[]
}

const DEFAULT_PRESET = OAUTH_CONNECTOR_PRESETS[0]!

function extractCapabilityChips(summary: string): string[] {
  return summary
    .split(/[,;&·]+/)
    .map((part) => part.replace(/^built-in:\s*/i, '').trim())
    .filter((part) => part.length > 0 && part.length <= 28)
    .slice(0, 3)
}

export function OAuthConnectorsPanel({
  canManageOrg,
  onChanged,
}: {
  canManageOrg: boolean
  onChanged?: () => void
}) {
  const [data, setData] = useState<OAuthConnectorsResponse | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [deviceFlow, setDeviceFlow] = useState<GitHubDeviceFlowState | null>(null)

  const [slug, setSlug] = useState(DEFAULT_PRESET.slug)
  const [name, setName] = useState(DEFAULT_PRESET.name)
  const [provider, setProvider] = useState<OAuthConnectorProvider>(DEFAULT_PRESET.provider)
  const [tenantId, setTenantId] = useState('')
  const [authorizationUrl, setAuthorizationUrl] = useState(DEFAULT_PRESET.authorizationUrl)
  const [tokenUrl, setTokenUrl] = useState(DEFAULT_PRESET.tokenUrl)
  const [clientId, setClientId] = useState('')
  const [clientSecret, setClientSecret] = useState('')
  const [scopes, setScopes] = useState(DEFAULT_PRESET.recommendedScopes.join(' '))
  const [mcpUrl, setMcpUrl] = useState('')
  const [saving, setSaving] = useState(false)
  const [adding, setAdding] = useState(false)
  const [dcrBusyKey, setDcrBusyKey] = useState<string | null>(null)
  const [customMcpOpen, setCustomMcpOpen] = useState(false)
  const [customMcpUrl, setCustomMcpUrl] = useState('')
  const [customMcpName, setCustomMcpName] = useState('')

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

  const applyPreset = useCallback(
    (preset: OAuthConnectorPreset, overrideTenant?: string) => {
      setProvider(preset.provider)
      setSlug(preset.slug)
      setName(preset.name)
      if (preset.provider === 'microsoft') {
        const t = (overrideTenant ?? tenantId).trim() || 'common'
        setAuthorizationUrl(
          `https://login.microsoftonline.com/${encodeURIComponent(t)}/oauth2/v2.0/authorize`,
        )
        setTokenUrl(`https://login.microsoftonline.com/${encodeURIComponent(t)}/oauth2/v2.0/token`)
      } else {
        setAuthorizationUrl(preset.authorizationUrl)
        setTokenUrl(preset.tokenUrl)
      }
      setScopes(preset.recommendedScopes.join(' '))
      setError('')
    },
    [tenantId],
  )

  const applyEntraTenant = () => {
    const t = tenantId.trim() || 'common'
    setProvider('microsoft')
    setAuthorizationUrl(
      `https://login.microsoftonline.com/${encodeURIComponent(t)}/oauth2/v2.0/authorize`,
    )
    setTokenUrl(`https://login.microsoftonline.com/${encodeURIComponent(t)}/oauth2/v2.0/token`)
    if (!scopes.trim()) {
      setScopes(DEFAULT_PRESET.recommendedScopes.join(' '))
    }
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
      setAdding(false)
      setNotice('Added. Choose Sign in to use your own account.')
      await load()
      onChanged?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save OAuth connector app')
    } finally {
      setSaving(false)
    }
  }

  const handleDeviceConnect = async (appId: string, appName: string) => {
    setBusyId(appId)
    setError('')
    try {
      setDeviceFlow(await startGitHubDeviceFlowApi(appId, appName))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start GitHub device sign-in')
    } finally {
      setBusyId(null)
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
      const parsed = new URL(res.authorizeUrl)
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error('Server returned an invalid OAuth authorization URL.')
      }
      window.location.assign(parsed.toString())
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start OAuth sign-in')
      setBusyId(null)
    }
  }

  const handleRegisterMcp = async (input: {
    key: string
    mcpUrl: string
    name?: string
    slug?: string
    provider?: OAuthConnectorProvider
  }) => {
    if (dcrBusyKey) return
    setDcrBusyKey(input.key)
    setError('')
    setNotice('')
    try {
      const registered = await apiFetch<unknown>('/api/oauth-connectors/register-mcp', {
        method: 'POST',
        body: JSON.stringify({
          mcpUrl: input.mcpUrl,
          ...(input.name ? { name: input.name } : {}),
          ...(input.slug ? { slug: input.slug } : {}),
          ...(input.provider ? { provider: input.provider } : {}),
        }),
      })
      const { appId } = extractRegisteredConnectorResult(registered)
      setCustomMcpUrl('')
      setCustomMcpName('')
      setCustomMcpOpen(false)
      await load()
      onChanged?.()
      if (appId) {
        await handleConnect(appId)
        return
      }
      setNotice('Registered. Choose Sign in above to finish connecting your account.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Automatic MCP registration failed')
    } finally {
      setDcrBusyKey(null)
    }
  }

  const handleOneClickPreset = (preset: OneClickMcpPreset) => {
    const existing = findRegisteredMcpApp(preset.mcpUrl)
    if (existing) {
      void handleConnect(existing.id)
      return
    }
    void handleRegisterMcp({
      key: preset.id,
      mcpUrl: preset.mcpUrl,
      name: preset.name,
      slug: preset.slug,
      provider: preset.provider,
    })
  }

  const handleCustomMcpSubmit = (e: FormEvent) => {
    e.preventDefault()
    const checked = validateCustomMcpUrl(customMcpUrl)
    if (!checked.ok) {
      setError(checked.error)
      return
    }
    void handleRegisterMcp({
      key: 'custom',
      mcpUrl: checked.url,
      name: customMcpName.trim() || checked.suggestedName,
    })
  }

  const handleDisconnect = async (appId: string) => {
    setBusyId(appId)
    setError('')
    try {
      await apiFetch(`/api/oauth-connectors/apps/${encodeURIComponent(appId)}/connection`, {
        method: 'DELETE',
      })
      setNotice('Disconnected.')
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
      setNotice('Removed.')
      await load()
      onChanged?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove app')
    } finally {
      setBusyId(null)
    }
  }

  const activePreset = findOAuthConnectorPreset(provider)
  const activeSetupLink = data?.callbackUrl
    ? buildOAuthSetupLink(provider, data.callbackUrl)
    : buildOAuthSetupLink(provider, '')

  const findRegisteredMcpApp = (targetUrl: string): OAuthConnectorAppView | undefined => {
    const targetKey = normalizeMcpUrlKey(targetUrl)
    if (!targetKey) return undefined
    return (data?.apps ?? []).find((app) => normalizeMcpUrlKey(app.mcpUrl) === targetKey)
  }

  const presetStatus = (presetProvider: OAuthConnectorProvider): 'connected' | 'configured' | null => {
    const matches = (data?.apps ?? []).filter((app) => app.provider === presetProvider)
    if (matches.length === 0) return null
    return matches.some((app) => app.connection.connected) ? 'connected' : 'configured'
  }

  const renderPresetGrid = (mode: 'launch' | 'select') => (
    <div className="brand-picker-grid" role="group" aria-label="Supported apps">
      {OAUTH_CONNECTOR_PRESETS.map((preset) => {
        const status = presetStatus(preset.provider)
        const selected = mode === 'select' && provider === preset.provider
        const chips = extractCapabilityChips(preset.builtInToolsSummary)
        const showOneClickHint = !status && hasOneClickDcrAlternative(preset.provider)
        return (
          <button
            key={preset.provider}
            type="button"
            className={['brand-picker-card', selected ? 'brand-picker-card-active' : '']
              .filter(Boolean)
              .join(' ')}
            aria-pressed={mode === 'select' ? selected : undefined}
            onClick={() => {
              applyPreset(preset)
              if (mode === 'launch') setAdding(true)
            }}
          >
            <BrandIcon name={preset.provider} fallback="app" size={18} framed />
            <span className="brand-picker-card-body">
              <span className="brand-picker-card-head">
                <strong className="brand-picker-card-title">{preset.shortLabel}</strong>
                {status === 'connected' ? (
                  <Tag tone="ok">Connected</Tag>
                ) : status === 'configured' ? (
                  <Tag tone="accent">Added</Tag>
                ) : showOneClickHint ? (
                  <Tag tone="accent">1-click available above</Tag>
                ) : null}
              </span>
              {chips.length > 0 ? (
                <span className="connector-cap-chips">
                  {chips.map((chip) => (
                    <span key={chip} className="connector-cap-chip">
                      {chip}
                    </span>
                  ))}
                </span>
              ) : (
                <span className="brand-picker-card-desc">{preset.builtInToolsSummary}</span>
              )}
              {mode === 'launch' ? (
                <span className="brand-picker-card-footer">
                  <span className="brand-picker-card-cta">
                    {status ? 'Manage →' : '+ Connect'}
                  </span>
                </span>
              ) : null}
            </span>
          </button>
        )
      })}
    </div>
  )

  return (
      <SectionCard
        title="Apps"
        description="Connect your work accounts for chat tools."
        actions={
          <div className="settings-inline-row">
            <Hint text="Sign in once with Google, GitHub, Microsoft 365, or other apps. Switch an app on under Tools in any chat, or type @ and its name." />
            {canManageOrg ? (
              <Button variant={data?.apps.length ? 'secondary' : 'primary'} size="sm" aria-expanded={adding} onClick={() => setAdding(!adding)}>
                {adding ? 'Close' : 'Add an app'}
              </Button>
            ) : null}
          </div>
        }
      >
        {error ? <Banner tone="danger">{error}</Banner> : null}
        {notice ? <Banner tone="ok">{notice}</Banner> : null}

        {data?.githubDeviceClientConfigured && !data.apps.some((a) => a.provider === 'github' && a.enabled) ? (
          <div className="settings-inline-row">
            <Button variant="primary" size="sm" disabled={busyId === 'quick-start'} onClick={() => void handleDeviceConnect('quick-start', 'GitHub')}>
              <Icon name="key" size={14} />
              {busyId === 'quick-start' ? 'Starting…' : 'Sign in with GitHub (code)'}
            </Button>
          </div>
        ) : null}

        {canManageOrg ? (
          <div className="dcr-section" aria-label="One-click Remote MCP connect">
            <div className="dcr-section-head">
              <div className="dcr-section-lead">
                <span className="brand-section-label">One-click connect (no Client ID needed)</span>
                <Hint text="Uses standard MCP OAuth 2.1 Dynamic Client Registration with PKCE — tokens stay encrypted on your hub." />
              </div>
              <Button
                variant={customMcpOpen ? 'tonal' : 'ghost'}
                size="sm"
                aria-expanded={customMcpOpen}
                onClick={() => {
                  setCustomMcpOpen((prev) => !prev)
                  setError('')
                }}
              >
                <Icon name="plus" size={13} />
                Custom Remote MCP URL…
              </Button>
            </div>

            {customMcpOpen ? (
              <form className="dcr-custom-form" onSubmit={handleCustomMcpSubmit}>
                <div className="dcr-custom-fields">
                  <Input
                    type="url"
                    aria-label="Custom Remote MCP URL"
                    placeholder="https://mcp.example.com/mcp"
                    value={customMcpUrl}
                    disabled={dcrBusyKey !== null}
                    onChange={(e) => setCustomMcpUrl(e.target.value)}
                    required
                  />
                  <Input
                    type="text"
                    aria-label="Custom MCP display name"
                    placeholder="Display name (optional)"
                    value={customMcpName}
                    disabled={dcrBusyKey !== null}
                    onChange={(e) => setCustomMcpName(e.target.value)}
                  />
                </div>
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  disabled={dcrBusyKey !== null || !customMcpUrl.trim()}
                >
                  {dcrBusyKey === 'custom' ? 'Connecting…' : 'Connect'}
                </Button>
              </form>
            ) : null}

            <div className="dcr-picker-grid" role="group" aria-label="One-click MCP servers">
              {ONE_CLICK_MCP_PRESETS.map((preset) => {
                const existing = findRegisteredMcpApp(preset.mcpUrl)
                const isConnected = Boolean(existing?.connection.connected)
                const isBusy =
                  dcrBusyKey === preset.id || (existing !== undefined && busyId === existing.id)
                return (
                  <div key={preset.id} className="dcr-card">
                    <div className="dcr-card-top">
                      <BrandIcon name={preset.icon} fallback="mcp" size={18} framed />
                      <div className="dcr-card-meta">
                        <div className="dcr-card-title-row">
                          <strong className="brand-picker-card-title">{preset.name}</strong>
                          {isConnected ? (
                            <Tag tone="ok">Connected</Tag>
                          ) : existing ? (
                            <Tag tone="accent">Added</Tag>
                          ) : null}
                        </div>
                        <span className="brand-picker-card-desc">{preset.summary}</span>
                      </div>
                    </div>
                    <div className="dcr-card-actions">
                      <Button
                        variant={isConnected ? 'ghost' : 'secondary'}
                        size="sm"
                        disabled={dcrBusyKey !== null || isBusy}
                        onClick={() => handleOneClickPreset(preset)}
                      >
                        {isBusy
                          ? 'Connecting…'
                          : isConnected
                            ? 'Reconnect'
                            : existing
                              ? 'Sign in'
                              : 'Connect'}
                      </Button>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        ) : null}

        {data && data.apps.length > 0 ? (
          <div className="settings-stack-sm">
            {data.apps.map((app) => {
              const isNative = !app.mcpUrl && isNativeOAuthConnectorProvider(app.provider)
              const preset = findOAuthConnectorPreset(app.provider)
              const hasOverflow = app.connection.connected || canManageOrg
              const detailText = app.connection.connected
                ? [
                    app.connection.accountLabel ? `Signed in as ${app.connection.accountLabel}` : 'Signed in',
                    app.connection.connectedAt ? `on ${new Date(app.connection.connectedAt).toLocaleDateString()}` : '',
                    isNative && preset ? preset.builtInToolsSummary : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')
                : isNative && preset
                  ? preset.builtInToolsSummary
                  : `Sign in with ${preset?.shortLabel ?? app.name}.`
              return (
                <SettingsItemRow
                  key={app.id}
                  icon={
                    <BrandIcon
                      name={app.provider === 'generic' ? app.name : app.provider}
                      fallback="app"
                      size={18}
                    />
                  }
                  title={app.name}
                  status={
                    <StatusDot
                      state={app.connection.connected ? 'ready' : 'idle'}
                      label={app.connection.connected ? 'Connected' : 'Not connected'}
                    />
                  }
                  detail={detailText}
                  control={
                    <Button
                      variant={app.connection.connected ? 'secondary' : 'primary'}
                      size="sm"
                      disabled={busyId === app.id}
                      onClick={() =>
                        app.provider === 'github' && !app.hasClientSecret
                          ? void handleDeviceConnect(app.id, app.name)
                          : void handleConnect(app.id)
                      }
                    >
                      {app.connection.connected
                        ? 'Sign in again'
                        : busyId === app.id
                          ? 'Opening…'
                          : 'Sign in'}
                    </Button>
                  }
                  overflow={
                    hasOverflow || app.provider === 'github' ? (
                      <DropdownMenu
                        align="end"
                        ariaLabel={`Actions for ${app.name}`}
                        trigger={
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={busyId === app.id}
                            aria-label={`More actions for ${app.name}`}
                          >
                            <Icon name="more-horizontal" size={15} />
                          </Button>
                        }
                      >
                        {app.provider === 'github' ? (
                          <DropdownMenuItem onClick={() => void handleDeviceConnect(app.id, app.name)}>
                            <Icon name="key" size={14} />
                            <span>Sign in with code (Device Flow)</span>
                          </DropdownMenuItem>
                        ) : null}
                        {app.connection.connected ? (
                          <DropdownMenuItem onClick={() => void handleDisconnect(app.id)}>
                            <Icon name="x" size={14} />
                            <span>Disconnect account</span>
                          </DropdownMenuItem>
                        ) : null}
                        {app.connection.connected && canManageOrg ? (
                          <DropdownMenuSeparator />
                        ) : null}
                        {canManageOrg ? (
                          <DropdownMenuItem
                            danger
                            onClick={() => void handleDeleteApp(app.id)}
                          >
                            <Icon name="trash" size={14} />
                            <span>Remove app</span>
                          </DropdownMenuItem>
                        ) : null}
                      </DropdownMenu>
                    ) : null
                  }
                />
              )
            })}
          </div>
        ) : data && !canManageOrg ? (
          <EmptyState
            title="No apps yet"
            description="An owner or admin adds them, and then you can connect your account here."
          />
        ) : null}

        {canManageOrg && !adding ? (
          <div className="settings-stack-sm">
            <span className="brand-section-label">
              {data && data.apps.length > 0 ? 'Available app connectors' : 'Choose an app to connect'}
            </span>
            {renderPresetGrid('launch')}
          </div>
        ) : null}

        {canManageOrg && adding ? (
          <form className="member-form" onSubmit={(e) => void handleCreate(e)}>
            <div className="field field-wide">
              <strong>Add an app in three steps</strong>
              <span className="muted small">You do this once. After that, everyone just chooses Sign in.</span>
            </div>

            <div className="field field-wide">
              <div className="settings-stack-sm">
                <span className="small">1. Choose the app</span>
                {renderPresetGrid('select')}
              </div>
            </div>

            {provider === 'microsoft' ? (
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
                  <button type="button" className="ghost" onClick={applyEntraTenant}>
                    Apply Entra Tenant
                  </button>
                </div>
              </div>
            ) : null}

            <div className="field field-wide">
              <span className="small">2. Register this hub with the app</span>
              <span className="muted small">
                {activePreset?.setupHint ?? 'Create an OAuth client on the app’s own website.'} When it asks for a redirect or callback address, use this one:
              </span>
              {data?.callbackUrl || activeSetupLink ? (
                <div className="settings-inline-row">
                  {data?.callbackUrl ? (
                    <>
                      <code className="small settings-break-all">{data.callbackUrl}</code>
                      <CopyButton text={data.callbackUrl} label="Copy callback address" />
                    </>
                  ) : null}
                  {activeSetupLink ? (
                    <a
                      className="oauth-setup-link"
                      href={activeSetupLink.url}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <span>{activeSetupLink.label}</span>
                      <Icon name="external-link" size={13} />
                    </a>
                  ) : null}
                </div>
              ) : null}
            </div>

            <div className="field field-wide">
              <span className="small">3. Paste what it gives you</span>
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
              <label htmlFor="oauth-client-secret">Client Secret (leave blank if it gave none)</label>
              <input
                id="oauth-client-secret"
                type="password"
                autoComplete="new-password"
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
                placeholder="Stored encrypted"
              />
            </div>

            <details className="field field-wide import-skill" open={provider === 'generic' || undefined}
              // A closed section can't show which field stopped Add app.
              onInvalidCapture={(e) => (e.currentTarget.open = true)}
            >
              <summary>Advanced settings (already filled in)</summary>
              <div className="member-form">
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
                onChange={(e) => {
                  const next = e.target.value as OAuthConnectorProvider
                  const preset = findOAuthConnectorPreset(next)
                  if (preset) applyPreset(preset)
                  else setProvider('generic')
                }}
              >
                <option value="microsoft">Microsoft 365 (Entra ID)</option>
                <option value="google">Google Workspace</option>
                <option value="github">GitHub</option>
                <option value="slack">Slack</option>
                <option value="notion">Notion</option>
                <option value="linear">Linear</option>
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
                placeholder="https://provider.example.com/oauth/authorize"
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
                placeholder="https://provider.example.com/oauth/token"
                required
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
              <label htmlFor="oauth-mcp-url">Remote MCP URL (optional — leave blank for built-in tools)</label>
              <input
                id="oauth-mcp-url"
                type="url"
                value={mcpUrl}
                onChange={(e) => setMcpUrl(e.target.value)}
                placeholder="https://mcp.example.com"
              />
            </div>
              </div>
            </details>
            <div className="member-form-actions">
              <button type="submit" className="primary" disabled={saving}>
                {saving ? 'Saving…' : 'Add app'}
              </button>
            </div>
          </form>
        ) : null}
        <GitHubDeviceFlowDialog
          flow={deviceFlow}
          onClose={() => setDeviceFlow(null)}
          onConnected={() => {
            setDeviceFlow(null)
            setNotice('Connected to GitHub.')
            void load()
            onChanged?.()
          }}
        />
      </SectionCard>
  )
}
