/**
 * Zero-Client Remote Access panel (Settings -> Admin & Server -> Remote access).
 *
 * Lets the instance admin expose the hub over HTTPS using hub-only Tailscale
 * Funnel, a Cloudflare Named Tunnel (custom domain), or a temporary Cloudflare
 * Quick Tunnel — without requiring a VPN client on phones or laptops.
 *
 * Security invariants:
 * - Cloudflare tunnel tokens are write-only (never echoed back; cleared from
 *   local input state immediately after save).
 * - Public exposure without SSO or admin 2FA requires explicit acknowledgement
 *   (`allowWithoutMfa`) plus fresh admin re-authentication (`ReauthFields`).
 * - Pure UI primitives from `apps/web/src/ui/` — zero hardcoded hex colors,
 *   zero inline `style={{}}`, zero raw HTML injection.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { safeHttpUrl } from '@morehelm/shared'
import { ApiError, errorMessage } from '../api.js'
import {
  getRemoteAccessStatus,
  startRemoteAccess,
  stopRemoteAccess,
  updateRemoteAccessConfig,
  type RemoteAccessMode,
  type RemoteAccessRuntimeState,
  type RemoteAccessStatus,
} from '../remote-access-api.js'
import {
  Banner,
  Button,
  ButtonGroup,
  Icon,
  Input,
  SectionCard,
  StatusDot,
  Switch,
  Tag,
  type StatusDotState,
  type TagTone,
} from '../ui/index.js'
import { ReauthFields } from './ReauthFields.js'

export interface RemoteAccessPanelProps {
  refreshKey?: number
  onForbidden?: () => void
}

const STARTING_POLL_MS = 2_500

const MODE_LABELS: Record<RemoteAccessMode, string> = {
  tailscale_funnel: 'Tailscale Funnel (Hub-only)',
  cloudflare_named: 'Cloudflare Named Tunnel',
  cloudflare_quick: 'Cloudflare Quick Tunnel (Test)',
  none: 'Off (Local / Private only)',
}

function stateLabel(state: RemoteAccessRuntimeState): string {
  switch (state) {
    case 'connected':
      return 'Connected'
    case 'starting':
      return 'Starting…'
    case 'error':
      return 'Error'
    default:
      return 'Stopped'
  }
}

function stateTagTone(state: RemoteAccessRuntimeState): TagTone {
  switch (state) {
    case 'connected':
      return 'ok'
    case 'starting':
      return 'warn'
    case 'error':
      return 'danger'
    default:
      return 'neutral'
  }
}

function stateDot(state: RemoteAccessRuntimeState): StatusDotState {
  switch (state) {
    case 'connected':
      return 'ready'
    case 'starting':
      return 'working'
    case 'error':
      return 'offline'
    default:
      return 'idle'
  }
}

export function RemoteAccessPanel({ refreshKey = 0, onForbidden }: RemoteAccessPanelProps) {
  const [status, setStatus] = useState<RemoteAccessStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')

  // Editable form draft synced on initial load / explicit refresh.
  const [mode, setMode] = useState<RemoteAccessMode>('none')
  const [publicUrl, setPublicUrl] = useState('')
  const [cloudflareToken, setCloudflareToken] = useState('')
  const [clearSavedToken, setClearSavedToken] = useState(false)
  const [allowWithoutMfa, setAllowWithoutMfa] = useState(false)

  // Fresh admin re-authentication fields.
  const [reauthPassword, setReauthPassword] = useState('')
  const [reauthTotpCode, setReauthTotpCode] = useState('')

  const [busyAction, setBusyAction] = useState<'save' | 'start' | 'stop' | null>(null)
  const [actionError, setActionError] = useState('')
  const [actionNotice, setActionNotice] = useState('')
  const [publicUrlError, setPublicUrlError] = useState('')
  const [tokenError, setTokenError] = useState('')
  const [copiedUrl, setCopiedUrl] = useState(false)
  const [errorFocusTarget, setErrorFocusTarget] = useState<{
    kind: 'url' | 'token' | 'mfa' | 'reauth' | 'banner'
    seq: number
  } | null>(null)

  const publicUrlInputRef = useRef<HTMLInputElement>(null)
  const tokenInputRef = useRef<HTMLInputElement>(null)
  const mfaSectionRef = useRef<HTMLDivElement>(null)
  const actionErrorRef = useRef<HTMLDivElement>(null)

  const queueErrorFocus = useCallback((kind: 'url' | 'token' | 'mfa' | 'reauth' | 'banner') => {
    setErrorFocusTarget((prev) => ({ kind, seq: (prev?.seq ?? 0) + 1 }))
  }, [])

  useEffect(() => {
    if (!errorFocusTarget) return
    const target =
      errorFocusTarget.kind === 'url'
        ? publicUrlInputRef.current
        : errorFocusTarget.kind === 'token'
          ? tokenInputRef.current
          : errorFocusTarget.kind === 'mfa'
            ? mfaSectionRef.current
            : errorFocusTarget.kind === 'reauth'
              ? document.getElementById('remote-access-reauth-password')
              : actionErrorRef.current
    if (!target) return
    target.scrollIntoView({ behavior: 'smooth', block: 'center' })
    if (typeof target.focus === 'function') {
      target.focus({ preventScroll: true })
    }
  }, [errorFocusTarget])

  const syncDraftFromStatus = useCallback((next: RemoteAccessStatus) => {
    setMode(next.mode)
    setPublicUrl(next.configuredPublicUrl ?? '')
    setAllowWithoutMfa(next.allowWithoutMfa)
    setCloudflareToken('')
    setClearSavedToken(false)
    setPublicUrlError('')
    setTokenError('')
  }, [])

  const fetchStatus = useCallback(
    async (syncDraft: boolean) => {
      try {
        const next = await getRemoteAccessStatus()
        setStatus(next)
        setLoadError('')
        if (syncDraft) syncDraftFromStatus(next)
      } catch (err: unknown) {
        if (err instanceof ApiError && err.status === 403) {
          onForbidden?.()
          return
        }
        setLoadError(errorMessage(err))
      } finally {
        setLoading(false)
      }
    },
    [onForbidden, syncDraftFromStatus],
  )

  useEffect(() => {
    setLoading(true)
    void fetchStatus(true)
  }, [fetchStatus, refreshKey])

  // Poll gently while the tunnel is starting so a live trycloudflare.com URL
  // or Connected transition updates automatically without manual refresh.
  useEffect(() => {
    if (!status || status.state !== 'starting') return
    const timer = window.setInterval(() => {
      void fetchStatus(false)
    }, STARTING_POLL_MS)
    return () => window.clearInterval(timer)
  }, [status?.state, fetchStatus])

  async function handleCopyLiveUrl() {
    if (!status?.livePublicUrl) return
    try {
      await navigator.clipboard?.writeText(status.livePublicUrl)
      setCopiedUrl(true)
      window.setTimeout(() => setCopiedUrl(false), 1800)
    } catch {
      /* clipboard blocked */
    }
  }

  function buildReauthPayload() {
    return {
      ...(reauthPassword ? { password: reauthPassword } : {}),
      ...(reauthTotpCode.trim() ? { totpCode: reauthTotpCode.trim() } : {}),
    }
  }

  function validatePublicHttpsUrl(value: string): string {
    try {
      const parsed = new URL(value)
      if (parsed.protocol !== 'https:') {
        return 'Public URL must use https:// (for example https://ai.example.com).'
      }
      if ((parsed.pathname !== '' && parsed.pathname !== '/') || parsed.search || parsed.hash) {
        return 'Public URL must be an origin without a path, query, or hash.'
      }
      return ''
    } catch {
      return 'Enter a valid https:// public URL (for example https://ai.example.com).'
    }
  }

  function handleActionFailure(err: unknown, currentMode: RemoteAccessMode): void {
    if (err instanceof ApiError && err.status === 403) {
      onForbidden?.()
      return
    }
    const msg = errorMessage(err)
    setActionError(msg)
    if (err instanceof ApiError && err.status === 401) {
      queueErrorFocus('reauth')
      return
    }
    if (currentMode === 'cloudflare_named' && /public\s*url|publicurl/i.test(msg)) {
      setPublicUrlError(msg)
      queueErrorFocus('url')
      return
    }
    if (currentMode === 'cloudflare_named' && /tunnel\s*token|cloudflare\s*token/i.test(msg)) {
      setTokenError(msg)
      queueErrorFocus('token')
      return
    }
    queueErrorFocus('banner')
  }

  async function handleSave(connectNow: boolean) {
    if (busyAction) return
    setActionError('')
    setActionNotice('')
    setPublicUrlError('')
    setTokenError('')

    const wantsEnable = connectNow && mode !== 'none'
    const trimmedUrl = publicUrl.trim()
    const trimmedToken = cloudflareToken.trim()
    const effectiveHasToken = clearSavedToken
      ? trimmedToken.length > 0
      : trimmedToken.length > 0 || Boolean(status?.hasCloudflareToken)

    if (mode === 'cloudflare_named') {
      const urlErr =
        wantsEnable && !trimmedUrl
          ? 'Enter a valid https:// public URL for Cloudflare Named Tunnel.'
          : trimmedUrl
            ? validatePublicHttpsUrl(trimmedUrl)
            : ''
      const tokErr =
        wantsEnable && !effectiveHasToken
          ? 'Paste your Cloudflare tunnel token before starting Cloudflare Named Tunnel.'
          : ''

      if (urlErr || tokErr) {
        setPublicUrlError(urlErr)
        setTokenError(tokErr)
        setActionError(urlErr || tokErr)
        queueErrorFocus(urlErr ? 'url' : 'token')
        return
      }
    }

    if (wantsEnable && status && !status.mfaOrSsoReady && !allowWithoutMfa) {
      setActionError(
        'Enable 2FA/SSO first, or turn on the explicit acknowledgement below before exposing password-only login publicly.',
      )
      queueErrorFocus('mfa')
      return
    }

    setBusyAction('save')
    try {
      const payload = {
        ...buildReauthPayload(),
        mode,
        enabled: wantsEnable,
        allowWithoutMfa,
        ...(mode === 'cloudflare_named'
          ? { publicUrl: trimmedUrl || null }
          : {}),
        ...(clearSavedToken
          ? { cloudflareToken: null }
          : trimmedToken.length > 0
            ? { cloudflareToken: trimmedToken }
            : {}),
      }
      const next = await updateRemoteAccessConfig(payload)
      setStatus(next)
      syncDraftFromStatus(next)
      setReauthPassword('')
      setReauthTotpCode('')
      setActionNotice(
        next.mode === 'none'
          ? 'Remote access disabled. Your hub is private to localhost and your local network.'
          : wantsEnable
            ? next.state === 'connected'
              ? `Connected via ${MODE_LABELS[next.mode]}.`
              : `Saved and starting ${MODE_LABELS[next.mode]}…`
            : `Saved ${MODE_LABELS[next.mode]} configuration (currently stopped).`,
      )
    } catch (err: unknown) {
      handleActionFailure(err, mode)
      if (!(err instanceof ApiError && (err.status === 401 || err.status === 403))) {
        void getRemoteAccessStatus()
          .then((fresh) => setStatus(fresh))
          .catch(() => undefined)
      }
    } finally {
      setBusyAction(null)
    }
  }

  async function handleStart() {
    if (busyAction) return
    setActionError('')
    setActionNotice('')
    setPublicUrlError('')
    setTokenError('')
    setBusyAction('start')
    try {
      const next = await startRemoteAccess(buildReauthPayload())
      setStatus(next)
      syncDraftFromStatus(next)
      setReauthPassword('')
      setReauthTotpCode('')
      setActionNotice(
        next.state === 'connected'
          ? `Remote access connected via ${MODE_LABELS[next.mode]}.`
          : `Starting ${MODE_LABELS[next.mode]}…`,
      )
    } catch (err: unknown) {
      handleActionFailure(err, status?.mode ?? mode)
      if (!(err instanceof ApiError && (err.status === 401 || err.status === 403))) {
        void getRemoteAccessStatus()
          .then((fresh) => setStatus(fresh))
          .catch(() => undefined)
      }
    } finally {
      setBusyAction(null)
    }
  }

  async function handleStop() {
    if (busyAction) return
    setActionError('')
    setActionNotice('')
    setPublicUrlError('')
    setTokenError('')
    setBusyAction('stop')
    try {
      const next = await stopRemoteAccess(buildReauthPayload())
      setStatus(next)
      syncDraftFromStatus(next)
      setReauthPassword('')
      setReauthTotpCode('')
      setActionNotice('Remote access stopped.')
    } catch (err: unknown) {
      handleActionFailure(err, status?.mode ?? mode)
    } finally {
      setBusyAction(null)
    }
  }

  function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void handleSave(mode !== 'none')
  }

  if (loading && !status) {
    return <p className="empty-hint">Checking remote access status…</p>
  }

  if (loadError && !status) {
    return (
      <Banner
        tone="danger"
        action={
          <Button variant="ghost" size="sm" onClick={() => void fetchStatus(true)}>
            Try again
          </Button>
        }
      >
        {loadError}
      </Banner>
    )
  }

  if (!status) {
    return <p className="empty-hint">Remote access status is unavailable.</p>
  }

  const isActive = status.state === 'connected' || status.state === 'starting'
  const safeLiveHref = status.livePublicUrl ? safeHttpUrl(status.livePublicUrl) : null
  const tailscaleTagTone: TagTone =
    status.binaries.tailscale.status === 'ready'
      ? 'ok'
      : status.binaries.tailscale.installed
        ? 'warn'
        : 'neutral'
  const tailscaleTagLabel =
    status.binaries.tailscale.status === 'ready'
      ? 'Tailscale ready'
      : status.binaries.tailscale.installed
        ? 'Setup needed'
        : 'Not installed'
  const cloudflaredTagTone: TagTone = status.binaries.cloudflared.installed ? 'ok' : 'warn'
  const cloudflaredTagLabel = status.binaries.cloudflared.installed
    ? 'cloudflared ready'
    : 'cloudflared not found'

  return (
    <div className="settings-stack">
      <div id="remote-access-status" className="settings-anchor">
        <SectionCard
          title="Remote access"
          description="Expose your MoreHelm hub over HTTPS so you can use it from any phone or laptop with zero VPN app installed on client devices."
          actions={
            <div className="remote-status-badges">
              <StatusDot
                state={stateDot(status.state)}
                size="sm"
                pulse={status.state === 'starting'}
                ariaLabel={`Remote access ${stateLabel(status.state)}`}
              />
              <Tag tone={stateTagTone(status.state)}>{stateLabel(status.state)}</Tag>
              {status.mode !== 'none' ? <Tag tone="neutral">{MODE_LABELS[status.mode]}</Tag> : null}
            </div>
          }
        >
          <div className="settings-stack-sm">
            {status.livePublicUrl ? (
              <div className="remote-live-url-row">
                <Input
                  readOnly
                  value={status.livePublicUrl}
                  aria-label="Live public HTTPS URL"
                  className="settings-mono-input"
                  onFocus={(event) => event.currentTarget.select()}
                />
                <ButtonGroup>
                  <Button variant="secondary" size="sm" onClick={() => void handleCopyLiveUrl()}>
                    <Icon name={copiedUrl ? 'check' : 'copy'} size={14} />
                    {copiedUrl ? 'Copied' : 'Copy URL'}
                  </Button>
                  {safeLiveHref ? (
                    <a
                      href={safeLiveHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="ui-btn ui-btn-ghost ui-btn-sm"
                    >
                      <Icon name="external-link" size={14} />
                      Open
                    </a>
                  ) : null}
                </ButtonGroup>
              </div>
            ) : (
              <p className="muted small settings-zero-margin">
                {status.state === 'starting'
                  ? 'Waiting for the tunnel to publish its HTTPS URL…'
                  : 'No public URL is active right now. Choose a mode below to enable zero-client HTTPS access.'}
              </p>
            )}

            {status.lastError ? (
              <Banner tone="danger" role="alert">
                {status.lastError}
              </Banner>
            ) : null}

            {status.mode !== 'none' ? (
              <ButtonGroup>
                {isActive ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={busyAction !== null}
                    onClick={() => void handleStop()}
                  >
                    {busyAction === 'stop' ? 'Stopping…' : 'Stop tunnel'}
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={busyAction !== null}
                    onClick={() => void handleStart()}
                  >
                    {busyAction === 'start' ? 'Starting…' : 'Start tunnel'}
                  </Button>
                )}
              </ButtonGroup>
            ) : null}
          </div>
        </SectionCard>
      </div>

      <form
        noValidate
        onSubmit={handleFormSubmit}
        className="settings-stack"
        aria-label="Remote access configuration"
      >
        <div id="remote-access-mode" className="settings-anchor">
          <SectionCard
            title="Choose remote ingress mode"
            description="Only the hub runs the tunnel. Phones, tablets, and laptops connect over standard HTTPS."
          >
            <div className="settings-stack">
              <div
                className="remote-mode-grid"
                role="radiogroup"
                aria-label="Remote access mode"
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={mode === 'tailscale_funnel'}
                  className={
                    mode === 'tailscale_funnel'
                      ? 'remote-mode-card remote-mode-card-selected'
                      : 'remote-mode-card'
                  }
                  onClick={() => {
                    setMode('tailscale_funnel')
                    setPublicUrlError('')
                    setTokenError('')
                    setActionError('')
                  }}
                >
                  <div className="remote-mode-card-head">
                    <span className="remote-mode-card-title">
                      <Icon name="globe" size={16} />
                      <span>Tailscale Funnel (Hub-only)</span>
                    </span>
                    <Tag tone={tailscaleTagTone}>{tailscaleTagLabel}</Tag>
                  </div>
                  <p className="remote-mode-card-desc">
                    Permanent HTTPS on your hub&apos;s <code>.ts.net</code> URL with no VPN app needed on
                    your phone or laptop.
                  </p>
                </button>

                <button
                  type="button"
                  role="radio"
                  aria-checked={mode === 'cloudflare_named'}
                  className={
                    mode === 'cloudflare_named'
                      ? 'remote-mode-card remote-mode-card-selected'
                      : 'remote-mode-card'
                  }
                  onClick={() => {
                    setMode('cloudflare_named')
                    setPublicUrlError('')
                    setTokenError('')
                    setActionError('')
                  }}
                >
                  <div className="remote-mode-card-head">
                    <span className="remote-mode-card-title">
                      <Icon name="shield" size={16} />
                      <span>Cloudflare Named Tunnel</span>
                    </span>
                    <Tag tone={cloudflaredTagTone}>{cloudflaredTagLabel}</Tag>
                  </div>
                  <p className="remote-mode-card-desc">
                    Custom HTTPS domain (e.g. <code>https://ai.example.com</code>) with optional
                    Cloudflare Access — no VPN app on any device.
                  </p>
                </button>

                <button
                  type="button"
                  role="radio"
                  aria-checked={mode === 'cloudflare_quick'}
                  className={
                    mode === 'cloudflare_quick'
                      ? 'remote-mode-card remote-mode-card-selected'
                      : 'remote-mode-card'
                  }
                  onClick={() => {
                    setMode('cloudflare_quick')
                    setPublicUrlError('')
                    setTokenError('')
                    setActionError('')
                  }}
                >
                  <div className="remote-mode-card-head">
                    <span className="remote-mode-card-title">
                      <Icon name="sparkles" size={16} />
                      <span>Cloudflare Quick Tunnel (Test)</span>
                    </span>
                    <Tag tone={cloudflaredTagTone}>{cloudflaredTagLabel}</Tag>
                  </div>
                  <p className="remote-mode-card-desc">
                    Instant temporary <code>*.trycloudflare.com</code> URL for testing (changes on hub
                    restart).
                  </p>
                </button>

                <button
                  type="button"
                  role="radio"
                  aria-checked={mode === 'none'}
                  className={
                    mode === 'none'
                      ? 'remote-mode-card remote-mode-card-selected'
                      : 'remote-mode-card'
                  }
                  onClick={() => {
                    setMode('none')
                    setPublicUrlError('')
                    setTokenError('')
                    setActionError('')
                  }}
                >
                  <div className="remote-mode-card-head">
                    <span className="remote-mode-card-title">
                      <Icon name="lock" size={16} />
                      <span>Off (Local / Private only)</span>
                    </span>
                    <Tag tone="neutral">Private</Tag>
                  </div>
                  <p className="remote-mode-card-desc">
                    Keep this hub reachable only on localhost, your LAN, or a private VPN.
                  </p>
                </button>
              </div>

              {mode === 'tailscale_funnel' ? (
                <div className="settings-subbox">
                  <div className="settings-inline-row-between">
                    <strong>Tailscale on this hub</strong>
                    <Tag tone={tailscaleTagTone}>{tailscaleTagLabel}</Tag>
                  </div>
                  {status.binaries.tailscale.httpsOrigin ? (
                    <p className="small settings-zero-margin">
                      Detected hub hostname:{' '}
                      <code>{status.binaries.tailscale.httpsOrigin}</code>
                    </p>
                  ) : null}
                  <p className="muted small settings-zero-margin">
                    {status.binaries.tailscale.summary}
                  </p>
                  {status.binaries.tailscale.status !== 'ready' ? (
                    <Banner tone="warn">
                      Enable MagicDNS, HTTPS Certificates, and Funnel in your Tailscale admin
                      console (and sign in on this hub with <code>tailscale up</code>) before
                      starting Tailscale Funnel.
                    </Banner>
                  ) : null}
                </div>
              ) : null}

              {mode === 'cloudflare_named' ? (
                <div className="settings-subbox">
                  {!status.binaries.cloudflared.installed ? (
                    <Banner tone="warn">{status.binaries.cloudflared.hint}</Banner>
                  ) : null}
                  <div className="field">
                    <label htmlFor="remote-access-public-url">Public HTTPS URL</label>
                    <Input
                      ref={publicUrlInputRef}
                      id="remote-access-public-url"
                      type="url"
                      placeholder="https://ai.example.com"
                      value={publicUrl}
                      autoComplete="off"
                      spellCheck={false}
                      aria-invalid={Boolean(publicUrlError) || undefined}
                      aria-describedby={publicUrlError ? 'remote-access-public-url-error' : undefined}
                      onChange={(event) => {
                        setPublicUrl(event.target.value)
                        setPublicUrlError('')
                        setActionError('')
                      }}
                    />
                    {publicUrlError ? (
                      <p id="remote-access-public-url-error" className="ui-field-error" role="alert">
                        {publicUrlError}
                      </p>
                    ) : null}
                    <span className="muted small">
                      Must match the hostname routed in Cloudflare Zero Trust → Networks → Tunnels.
                    </span>
                  </div>

                  <div className="field">
                    <div className="settings-inline-row-between">
                      <label htmlFor="remote-access-cf-token">Cloudflare Tunnel token</label>
                      {status.hasCloudflareToken && !clearSavedToken ? (
                        <div className="settings-inline-row">
                          <Tag tone="ok">Token saved</Tag>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                              setClearSavedToken(true)
                              setCloudflareToken('')
                              setTokenError('')
                            }}
                          >
                            Clear saved token
                          </Button>
                        </div>
                      ) : clearSavedToken ? (
                        <div className="settings-inline-row">
                          <Tag tone="warn">Will clear on save</Tag>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                              setClearSavedToken(false)
                              setTokenError('')
                            }}
                          >
                            Keep saved token
                          </Button>
                        </div>
                      ) : null}
                    </div>
                    <Input
                      ref={tokenInputRef}
                      id="remote-access-cf-token"
                      type="password"
                      placeholder={
                        status.hasCloudflareToken && !clearSavedToken
                          ? 'Leave blank to keep saved token'
                          : 'Paste token from Cloudflare Zero Trust'
                      }
                      value={cloudflareToken}
                      autoComplete="new-password"
                      spellCheck={false}
                      aria-invalid={Boolean(tokenError) || undefined}
                      aria-describedby={tokenError ? 'remote-access-cf-token-error' : undefined}
                      onChange={(event) => {
                        setCloudflareToken(event.target.value)
                        if (event.target.value.trim().length > 0) setClearSavedToken(false)
                        setTokenError('')
                        setActionError('')
                      }}
                    />
                    {tokenError ? (
                      <p id="remote-access-cf-token-error" className="ui-field-error" role="alert">
                        {tokenError}
                      </p>
                    ) : null}
                    <span className="muted small">
                      Encrypted at rest with AES-256-GCM and passed to <code>cloudflared</code> only
                      via environment variable (never in process arguments or logs).
                    </span>
                  </div>
                </div>
              ) : null}

              {mode === 'cloudflare_quick' ? (
                <div className="settings-subbox">
                  {!status.binaries.cloudflared.installed ? (
                    <Banner tone="warn">{status.binaries.cloudflared.hint}</Banner>
                  ) : (
                    <p className="muted small settings-zero-margin">
                      Launches an instant temporary <code>*.trycloudflare.com</code> HTTPS URL with
                      no Cloudflare account required. Great for testing — use Named Tunnel or
                      Tailscale Funnel for a permanent URL.
                    </p>
                  )}
                </div>
              ) : null}
            </div>
          </SectionCard>
        </div>

        {mode !== 'none' ? (
          <div
            id="remote-access-security"
            ref={mfaSectionRef}
            tabIndex={-1}
            className="settings-anchor"
          >
            <SectionCard
              title="Public exposure safety check"
              description="Protect sign-in before making your hub reachable from the public internet."
            >
              <div className="settings-stack-sm">
                {status.mfaOrSsoReady ? (
                  <Banner tone="ok">
                    <strong>Protected login active:</strong> Single sign-on (SSO) or admin
                    two-factor authentication (2FA) is enabled for this hub.
                  </Banner>
                ) : (
                  <>
                    <Banner tone="warn">
                      <strong>No SSO or admin 2FA detected:</strong> Exposing password-only login to
                      the internet is risky. Enable 2FA in <strong>Account → Security</strong> or
                      configure SSO first — or explicitly acknowledge below to proceed.
                    </Banner>
                    <Switch
                      checked={allowWithoutMfa}
                      onCheckedChange={(checked) => {
                        setAllowWithoutMfa(checked)
                        setActionError('')
                      }}
                      label="I understand the risk and allow public remote access without SSO or 2FA"
                    />
                  </>
                )}
              </div>
            </SectionCard>
          </div>
        ) : null}

        <SectionCard
          title="Confirm & apply"
          description="Fresh admin verification is required before changing or toggling remote ingress."
        >
          <div className="settings-stack">
            <ReauthFields
              idPrefix="remote-access-reauth"
              action="change or control remote access"
              password={reauthPassword}
              onPassword={(val) => {
                setReauthPassword(val)
                setActionError('')
              }}
              totpCode={reauthTotpCode}
              onTotpCode={(val) => {
                setReauthTotpCode(val)
                setActionError('')
              }}
            />

            {actionError ? (
              <div ref={actionErrorRef} tabIndex={-1}>
                <Banner tone="danger" role="alert">
                  {actionError}
                </Banner>
              </div>
            ) : null}
            {actionNotice ? <Banner tone="ok">{actionNotice}</Banner> : null}

            <ButtonGroup>
              <Button type="submit" variant="primary" disabled={busyAction !== null}>
                {busyAction === 'save'
                  ? 'Applying…'
                  : mode === 'none'
                    ? 'Save & disable remote access'
                    : 'Save & connect'}
              </Button>
              {mode !== 'none' ? (
                <Button
                  type="button"
                  variant="secondary"
                  disabled={busyAction !== null}
                  onClick={() => void handleSave(false)}
                >
                  Save without starting
                </Button>
              ) : null}
            </ButtonGroup>
          </div>
        </SectionCard>
      </form>
    </div>
  )
}
