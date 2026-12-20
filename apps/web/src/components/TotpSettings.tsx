import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import type { TotpSetupResponse } from '@overseeker/shared'
import {
  type AccountTotpStatus,
  disableTotp,
  enableTotp,
  errorMessage,
  getTotpStatus,
  startTotpSetup,
} from '../api.js'
import { Banner, ButtonGroup, SectionCard, Tag } from '../ui/index.js'

/**
 * Self-service RFC 6238 TOTP two-factor authentication management.
 */
export function TotpSettings() {
  const [status, setStatus] = useState<AccountTotpStatus | null>(null)
  const [setup, setSetup] = useState<TotpSetupResponse | null>(null)
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null)
  const [setupPassword, setSetupPassword] = useState('')
  const [verifyCode, setVerifyCode] = useState('')
  const [disablePassword, setDisablePassword] = useState('')
  const [disableCode, setDisableCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  async function reload() {
    try {
      setStatus(await getTotpStatus())
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  useEffect(() => {
    void reload()
  }, [])

  async function handleStartSetup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !setupPassword) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      setSetup(await startTotpSetup(setupPassword))
      setSetupPassword('')
      setVerifyCode('')
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleEnable(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const res = await enableTotp(verifyCode.trim())
      setRecoveryCodes(res.recoveryCodes)
      setSetup(null)
      setVerifyCode('')
      setNotice(
        'Two-factor authentication is now enabled and other sessions were signed out. Save your one-time recovery codes now.',
      )
      await reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleDisable(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await disableTotp(disablePassword, disableCode.trim())
      setDisablePassword('')
      setDisableCode('')
      setRecoveryCodes(null)
      setNotice('Two-factor authentication has been disabled and other sessions were signed out.')
      await reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <SectionCard
      title="Two-factor authentication (TOTP)"
      description="Protect sign-ins with a 6-digit authenticator app (1Password, Google Authenticator, Authy, Apple Passwords)."
      actions={
        status ? (
          <Tag tone={status.enabled ? 'ok' : 'neutral'}>
            {status.enabled ? 'Enabled' : 'Disabled'}
          </Tag>
        ) : null
      }
    >
      {error ? <Banner tone="danger">{error}</Banner> : null}
      {notice ? <Banner tone="ok">{notice}</Banner> : null}

      {recoveryCodes ? (
        <Banner tone="accent">
          <div className="settings-stack-sm">
            <strong className="small">One-time recovery codes (shown once)</strong>
            <pre className="totp-codes-pre">{recoveryCodes.join('\n')}</pre>
            <ButtonGroup>
              <button type="button" className="secondary" onClick={() => setRecoveryCodes(null)}>
                I have saved these codes
              </button>
            </ButtonGroup>
          </div>
        </Banner>
      ) : null}

      {status === null ? (
        <p className="muted small settings-zero-margin">Loading 2FA status…</p>
      ) : status.ssoOnly && !status.enabled ? (
        <p className="muted small settings-zero-margin">
          This account signs in via single sign-on (SSO) and has no local password. Manage
          multi-factor authentication in your identity provider.
        </p>
      ) : status.enabled ? (
        <form className="settings-stack-sm" onSubmit={handleDisable}>
          <p className="small settings-zero-margin">
            <strong>Status: Enabled</strong> ({status.recoveryCodesRemaining} recovery code
            {status.recoveryCodesRemaining === 1 ? '' : 's'} remaining)
          </p>
          {status.ssoOnly ? (
            <p className="muted small settings-zero-margin">
              This SSO-only account has no local password. Ask a workspace owner or instance admin
              to reset two-factor authentication if needed.
            </p>
          ) : (
            <div className="settings-inline-row">
              <input
                type="password"
                className="settings-grow-sm"
                value={disablePassword}
                onChange={(e) => setDisablePassword(e.target.value)}
                placeholder="Current password"
                autoComplete="current-password"
              />
              <input
                type="text"
                className="settings-grow-sm"
                value={disableCode}
                onChange={(e) => setDisableCode(e.target.value)}
                placeholder="6-digit code or recovery code"
              />
              <button
                type="submit"
                className="ghost danger"
                disabled={busy || !disablePassword || !disableCode.trim()}
              >
                {busy ? 'Disabling…' : 'Disable 2FA'}
              </button>
            </div>
          )}
        </form>
      ) : setup ? (
        <form className="settings-stack-sm" onSubmit={handleEnable}>
          <p className="small settings-zero-margin">
            Add this secret key to your authenticator app, then enter the generated 6-digit code:
          </p>
          <code className="settings-code-block">{setup.secretBase32}</code>
          <span className="muted small settings-break-all">
            URI: <code>{setup.otpauthUri}</code>
          </span>
          <div className="settings-inline-row">
            <input
              type="text"
              inputMode="numeric"
              className="settings-grow-sm"
              value={verifyCode}
              onChange={(e) => setVerifyCode(e.target.value)}
              placeholder="6-digit code"
              maxLength={8}
            />
            <ButtonGroup>
              <button type="submit" className="primary" disabled={busy || !verifyCode.trim()}>
                {busy ? 'Verifying…' : 'Verify & enable 2FA'}
              </button>
              <button type="button" className="ghost" onClick={() => setSetup(null)}>
                Cancel
              </button>
            </ButtonGroup>
          </div>
        </form>
      ) : (
        <form className="settings-inline-row" onSubmit={handleStartSetup}>
          <input
            type="password"
            className="settings-grow"
            value={setupPassword}
            onChange={(e) => setSetupPassword(e.target.value)}
            placeholder="Current password"
            autoComplete="current-password"
          />
          <button type="submit" className="secondary" disabled={busy || !setupPassword}>
            {busy ? 'Starting…' : 'Set up two-factor authentication'}
          </button>
        </form>
      )}
    </SectionCard>
  )
}
