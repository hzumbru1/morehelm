import { useEffect, useRef, useState } from 'react'
import { DesktopBrowserSignin } from './DesktopSignin.js'
import type { FormEvent } from 'react'
import type { SessionUser } from '@morehelm/shared'
import {
  SSO_START_PATH,
  acceptOrgInvite,
  clearInviteTokenFromUrl,
  clearRecoveryTokenFromUrl,
  ensureCsrfToken,
  errorMessage,
  getAuthStatus,
  getOidcStatus,
  login,
  readInviteTokenFromUrl,
  readRecoveryTokenFromUrl,
  register,
} from '../api.js'
import type { AuthStatus, OidcStatus } from '../api.js'
import { Banner, Button, Tag } from '../ui/index.js'
import { LegalModal } from './LegalModal.js'
import { AccountRecovery } from './AccountRecovery.js'

interface LoginProps {
  onAuthenticated: (session: SessionUser) => void
  sessionNotice?: string
}

type Mode = 'login' | 'register'

const MIN_PASSWORD_LENGTH = 12
const MAX_PASSWORD_LENGTH = 256

export function Login({ onAuthenticated, sessionNotice = '' }: LoginProps) {
  const [mode, setMode] = useState<Mode>('login')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [totpCode, setTotpCode] = useState('')
  const [totpRequired, setTotpRequired] = useState(false)
  const totpInputRef = useRef<HTMLInputElement>(null)
  const [oidcTotpChallenge, setOidcTotpChallenge] = useState(false)
  const [oidcTotpCode, setOidcTotpCode] = useState('')
  const [name, setName] = useState('')
  const [setupToken, setSetupToken] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [oidc, setOidc] = useState<OidcStatus | null>(null)
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null)
  const [ssoError, setSsoError] = useState('')
  const registrationEnabled = authStatus?.registrationEnabled ?? true
  const setupRequired = authStatus?.setupRequired ?? false

  // An invitation link (`/#invite=<token>`) opens an accept form: the invitee
  // sets their own password and the token authorizes account creation even
  // when registration is closed. The token is read once and cleared from the
  // address bar so a reload does not repeat the form.
  const [inviteToken, setInviteToken] = useState<string | null>(null)
  const [recoveryToken, setRecoveryToken] = useState<string | null>(null)
  const [invitePassword, setInvitePassword] = useState('')
  const [inviteConfirm, setInviteConfirm] = useState('')
  const [legalOpen, setLegalOpen] = useState(false)

  useEffect(() => {
    const recovery = readRecoveryTokenFromUrl()
    if (recovery !== null) {
      setRecoveryToken(recovery)
      clearRecoveryTokenFromUrl()
      return
    }
    const token = readInviteTokenFromUrl()
    if (token === null) return
    setInviteToken(token)
    clearInviteTokenFromUrl()
  }, [])

  // Fetch both public login-screen capabilities together. An old server or a
  // network failure keeps the original password/registration UI available.
  useEffect(() => {
    let cancelled = false
    void Promise.all([
      getOidcStatus().catch((): OidcStatus => ({ enabled: false, loginUrl: null })),
      getAuthStatus().catch((): AuthStatus => ({ registrationEnabled: true, setupRequired: false })),
    ]).then(([nextOidc, nextAuthStatus]) => {
      if (cancelled) return
      setOidc(nextOidc)
      setAuthStatus(nextAuthStatus)
    })
    return () => {
      cancelled = true
    }
  }, [])

  // The first account may be created in another browser while this page is open.
  useEffect(() => {
    if (authStatus?.registrationEnabled !== false) return
    setMode((current) => (current === 'register' ? 'login' : current))
    setSetupToken('')
  }, [authStatus])

  // A failed OIDC callback redirects back here with `?sso_error=<code>`.
  useEffect(() => {
    const code = readSsoErrorParam()
    if (code !== null) {
      setSsoError(ssoErrorMessage(code))
      clearSsoErrorParam()
      return
    }
    try {
      const url = new URL(window.location.href)
      if (url.searchParams.get('sso_required') === '1') {
        setSsoError(
          'This workspace now requires single sign-on, and password sessions were signed out — including the one you were using. Sign in through your identity provider.',
        )
        url.searchParams.delete('sso_required')
        window.history.replaceState(
          window.history.state,
          '',
          `${url.pathname}${url.search}${url.hash}`,
        )
      }
    } catch {
      /* history is best-effort */
    }
  }, [])

  // An OIDC callback for a 2FA-enabled account redirects here with `?totp_challenge=1`
  // alongside an HttpOnly `wb_totp_pending` cookie.
  useEffect(() => {
    if (!readTotpChallengeParam()) return
    setOidcTotpChallenge(true)
    clearTotpChallengeParam()
  }, [])

  async function handleOidcTotpSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const trimmed = oidcTotpCode.trim()
    if (!trimmed) {
      setError('Enter your 6-digit authenticator or recovery code.')
      return
    }
    setBusy(true)
    setError('')
    try {
      const csrfToken = await ensureCsrfToken()
      const response = await fetch('/api/auth/oidc/totp', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrfToken,
        },
        body: JSON.stringify({ totpCode: trimmed }),
      })
      const data = (await response.json().catch(() => null)) as
        | (SessionUser & { error?: string })
        | { error?: string }
        | null
      if (!response.ok) {
        throw new Error(
          data && typeof data.error === 'string'
            ? data.error
            : 'Two-factor verification failed.',
        )
      }
      if (!data || !('user' in data)) {
        throw new Error('Unexpected response from server.')
      }
      setOidcTotpChallenge(false)
      setOidcTotpCode('')
      onAuthenticated(data)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setError('')

    if (inviteToken !== null) {
      if (!invitePassword) {
        setError('Choose a password for your account.')
        return
      }
      if (
        invitePassword.length < MIN_PASSWORD_LENGTH ||
        invitePassword.length > MAX_PASSWORD_LENGTH
      ) {
        setError(
          `Password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`,
        )
        return
      }
      if (invitePassword !== inviteConfirm) {
        setError('The two passwords do not match.')
        return
      }
      setBusy(true)
      try {
        const session = await acceptOrgInvite(inviteToken, invitePassword)
        onAuthenticated(session)
      } catch (err) {
        setError(errorMessage(err))
      } finally {
        setBusy(false)
      }
      return
    }

    if (mode === 'register' && !registrationEnabled) {
      setError('Registration is closed. Ask an administrator to create your account.')
      return
    }
    const trimmedEmail = email.trim()
    if (!trimmedEmail || !password) {
      setError('Email and password are required.')
      return
    }
    if (mode === 'register' && !name.trim()) {
      setError('Name is required.')
      return
    }
    if (mode === 'register' && setupRequired && !setupToken) {
      setError('Setup token is required.')
      return
    }
    if (
      mode === 'register' &&
      (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH)
    ) {
      setError(
        `Password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`,
      )
      return
    }

    setBusy(true)
    try {
      const session =
        mode === 'login'
          ? await login(trimmedEmail, password, totpCode.trim() || undefined)
          : await register(
              trimmedEmail,
              password,
              name.trim(),
              setupRequired ? setupToken : undefined,
            )
      onAuthenticated(session)
    } catch (err) {
      const msg = errorMessage(err)
      if (msg.toLowerCase().includes('two-factor')) {
        setTotpRequired(true)
        totpInputRef.current?.focus()
      }
      setError(msg)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="auth-wrap">
      <div className="auth-card">
        <div className="auth-header">
          <div className="auth-title-row">
            <h1>MoreHelm</h1>
            <Tag tone="warn">Early Alpha</Tag>
          </div>
          <p className="muted small auth-subtitle">
            Early alpha — under active development. Chat with a harness on your local devices.
          </p>
        </div>

        {ssoError ? (
          <Banner
            tone="danger"
            role="alert"
            className="auth-banner"
            action={
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setSsoError('')}
                aria-label="Dismiss sign-in error"
              >
                Dismiss
              </Button>
            }
          >
            {ssoError}
          </Banner>
        ) : null}

        {recoveryToken !== null ? (
          <AccountRecovery
            token={recoveryToken}
            onAuthenticated={onAuthenticated}
            onDone={() => {
              setRecoveryToken(null)
              setError('')
            }}
          />
        ) : oidcTotpChallenge ? (
          <form className="stack" onSubmit={handleOidcTotpSubmit}>
            <Banner tone="accent">
              Two-factor authentication is enabled on your account. Enter the 6-digit code from
              your authenticator app or a recovery code to finish signing in with SSO.
            </Banner>
            <div className="field">
              <label htmlFor="oidc-totp-code">Authenticator or recovery code</label>
              <input
                id="oidc-totp-code"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                value={oidcTotpCode}
                placeholder="123456"
                onChange={(event) => setOidcTotpCode(event.target.value)}
              />
            </div>

            {error ? (
              <Banner tone="danger" role="alert">
                {error}
              </Banner>
            ) : null}

            <Button type="submit" variant="primary" disabled={busy || !oidcTotpCode.trim()}>
              {busy ? 'Verifying…' : 'Verify & sign in'}
            </Button>
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setOidcTotpChallenge(false)
                setOidcTotpCode('')
                setError('')
              }}
            >
              Back to sign in
            </Button>
          </form>
        ) : inviteToken !== null ? (
          <form className="stack" onSubmit={handleSubmit}>
            <Banner tone="accent">
              You were invited to join this workspace. Choose a password — the invitation link
              works once and expires in 7 days.
            </Banner>

            <div className="field">
              <label htmlFor="auth-invite-password">Password</label>
              <input
                id="auth-invite-password"
                type="password"
                value={invitePassword}
                autoComplete="new-password"
                minLength={MIN_PASSWORD_LENGTH}
                maxLength={MAX_PASSWORD_LENGTH}
                placeholder="••••••••"
                onChange={(event) => setInvitePassword(event.target.value)}
              />
              <p className="muted small auth-field-hint">
                Use {MIN_PASSWORD_LENGTH}–{MAX_PASSWORD_LENGTH} characters.
              </p>
            </div>

            <div className="field">
              <label htmlFor="auth-invite-confirm">Confirm password</label>
              <input
                id="auth-invite-confirm"
                type="password"
                value={inviteConfirm}
                autoComplete="new-password"
                placeholder="••••••••"
                onChange={(event) => setInviteConfirm(event.target.value)}
              />
            </div>

            {error ? (
              <Banner tone="danger" role="alert">
                {error}
              </Banner>
            ) : null}

            <Button type="submit" variant="primary" disabled={busy}>
              {busy ? 'Working…' : 'Accept invitation'}
            </Button>
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setInviteToken(null)
                setInvitePassword('')
                setInviteConfirm('')
                setError('')
              }}
            >
              Back to sign in
            </Button>
          </form>
        ) : (
          <>
            {registrationEnabled ? (
              <div className="tabs auth-tabs" role="tablist" aria-label="Authentication mode">
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'login'}
                  className={mode === 'login' ? 'tab active' : 'tab'}
                  onClick={() => {
                    setMode('login')
                    setError('')
                  }}
                >
                  Sign in
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'register'}
                  className={mode === 'register' ? 'tab active' : 'tab'}
                  onClick={() => {
                    setMode('register')
                    setError('')
                  }}
                >
                  Create account
                </button>
              </div>
            ) : null}

            {sessionNotice ? (
              <Banner tone="warn" role="status">
                {sessionNotice}
              </Banner>
            ) : null}

            <form className="stack" onSubmit={handleSubmit}>
              {mode === 'register' ? (
                <div className="field">
                  <label htmlFor="auth-name">Name</label>
                  <input
                    id="auth-name"
                    value={name}
                    autoComplete="name"
                    placeholder="Ada Lovelace"
                    onChange={(event) => setName(event.target.value)}
                  />
                </div>
              ) : null}

              {mode === 'register' && setupRequired ? (
                <div className="field">
                  <label htmlFor="auth-setup-token">Setup token</label>
                  <input
                    id="auth-setup-token"
                    name="setupToken"
                    type="password"
                    value={setupToken}
                    autoComplete="off"
                    placeholder="Provided by your server administrator"
                    onChange={(event) => setSetupToken(event.target.value)}
                  />
                </div>
              ) : null}

              <div className="field">
                <label htmlFor="auth-email">Email</label>
                <input
                  id="auth-email"
                  type="email"
                  value={email}
                  autoComplete={mode === 'login' ? 'username' : 'email'}
                  placeholder="ada@example.com"
                  onChange={(event) => setEmail(event.target.value)}
                />
              </div>

              <div className="field">
                <label htmlFor="auth-password">Password</label>
                <input
                  id="auth-password"
                  type="password"
                  value={password}
                  autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                  minLength={mode === 'register' ? MIN_PASSWORD_LENGTH : undefined}
                  maxLength={mode === 'register' ? MAX_PASSWORD_LENGTH : undefined}
                  placeholder="••••••••"
                  onChange={(event) => setPassword(event.target.value)}
                />
                {mode === 'register' ? (
                  <p className="muted small auth-field-hint">
                    Use {MIN_PASSWORD_LENGTH}–{MAX_PASSWORD_LENGTH} characters.
                  </p>
                ) : null}
              </div>

              {mode === 'login' ? (
                <div className="field">
                  <label htmlFor="login-totp">
                    {totpRequired
                      ? 'Authenticator or recovery code'
                      : 'Two-factor code (if enabled)'}
                  </label>
                  <input
                    ref={totpInputRef}
                    id="login-totp"
                    type="text"
                    autoComplete="one-time-code"
                    autoCapitalize="off"
                    spellCheck={false}
                    value={totpCode}
                    placeholder="6-digit code or recovery code"
                    onChange={(event) => setTotpCode(event.target.value)}
                  />
                </div>
              ) : null}

              {error ? (
                <Banner tone="danger" role="alert">
                  {error}
                </Banner>
              ) : null}

              <Button type="submit" variant="primary" disabled={busy}>
                {busy ? 'Working…' : mode === 'login' ? 'Sign in' : 'Create account'}
              </Button>
            </form>

            {oidc?.enabled ? (
              <>
                <div className="auth-divider" aria-hidden="true">
                  <span>or</span>
                </div>
                <a
                  className="sso-button"
                  href={oidc.loginUrl ?? SSO_START_PATH}
                  title="Sign in with single sign-on"
                >
                  Sign in with SSO
                </a>
              </>
            ) : null}

            <DesktopBrowserSignin />

            <p className="muted small auth-footnote">
              {!registrationEnabled
                ? 'Registration is closed — ask an administrator for an invite or account.'
                : mode === 'login'
                  ? 'New here? Create an account — it comes with its own workspace.'
                  : 'Registering creates a workspace with you as owner.'}
            </p>
            <div className="auth-legal-row">
              <Button variant="ghost" size="sm" onClick={() => setLegalOpen(true)}>
                License, Terms of Use &amp; Liability Disclaimer
              </Button>
            </div>
          </>
        )}
      </div>
      {legalOpen ? <LegalModal mode="viewer" onClose={() => setLegalOpen(false)} /> : null}
    </div>
  )
}

/* ------------------------------------------------------------------ sso ---- */

/**
 * Read `?sso_error=` from the OIDC callback redirect.
 *
 * Returns `null` when the parameter is absent (nothing to report) and `''` when
 * it is present without a code — the server contract treats an absent code as a
 * generic SSO failure.
 */
function readSsoErrorParam(): string | null {
  try {
    const params = new URLSearchParams(window.location.search)
    if (!params.has('sso_error')) return null
    return params.get('sso_error')?.trim() ?? ''
  } catch {
    return null
  }
}

/** Remove `sso_error` from the address bar so a reload does not repeat the banner. */
function clearSsoErrorParam(): void {
  try {
    const url = new URL(window.location.href)
    url.searchParams.delete('sso_error')
    window.history.replaceState(
      window.history.state,
      '',
      `${url.pathname}${url.search}${url.hash}`,
    )
  } catch {
    /* history is best-effort */
  }
}

/** True when an OIDC callback redirected back requesting a second-factor TOTP code. */
function readTotpChallengeParam(): boolean {
  try {
    const params = new URLSearchParams(window.location.search)
    return params.get('totp_challenge') === '1'
  } catch {
    return false
  }
}

/** Remove `totp_challenge` from the address bar after entering the 2FA step. */
function clearTotpChallengeParam(): void {
  try {
    const url = new URL(window.location.href)
    url.searchParams.delete('totp_challenge')
    window.history.replaceState(
      window.history.state,
      '',
      `${url.pathname}${url.search}${url.hash}`,
    )
  } catch {
    /* history is best-effort */
  }
}

/**
 * Human-readable message for an OIDC callback `sso_error` code.
 *
 * Codes are frozen by the server contract: `sso_not_configured`,
 * `sso_invalid_state`, `sso_denied`, `sso_failed`, `sso_not_provisioned`,
 * `sso_email_unverified`. Anything absent/unknown reads as a generic failure.
 */
function ssoErrorMessage(rawCode: string): string {
  const code = rawCode.toLowerCase()
  switch (code) {
    case 'sso_not_configured':
      return 'Single sign-on is not configured for this server. Sign in with your email and password instead.'
    case 'sso_invalid_state':
      return 'Single sign-on failed a security check (invalid or expired state). Start the sign-in again.'
    case 'sso_denied':
      return 'Single sign-on was denied or cancelled by the identity provider.'
    case 'sso_not_provisioned':
      return 'Your identity provider account is not provisioned for this workspace. Ask an owner to invite you, or sign in with email and password.'
    case 'sso_recovery_pending':
      return 'Account recovery is pending for this account. Finish it from the recovery link, or ask an administrator for a new one.'
    case 'sso_email_unverified':
      return 'The identity provider returned an unverified email address. Verify it there and try again.'
    case 'sso_link_required':
      return "This account isn't linked to your identity provider yet, and the hub won't link it by email alone. Sign in with your password, then link single sign-on in Account settings."
    case 'sso_identity_conflict':
      return 'That identity provider account is already linked to a different user. Ask an administrator to sort out the binding.'
    case 'sso_failed':
    default:
      return 'Single sign-on failed. Try again, or sign in with your email and password.'
  }
}
