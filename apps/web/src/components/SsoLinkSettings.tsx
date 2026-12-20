import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { errorMessage, getSsoLinkStatus, startSsoLink } from '../api.js'
import type { SsoLinkStatus } from '../api.js'
import { Banner, SectionCard, Tag } from '../ui/index.js'
import { Hint } from './Hint.js'

/**
 * Link this account to the hub's identity provider.
 *
 * The session proves whose account it is, a fresh password (and authenticator
 * code, when one is enrolled) proves it's still that person, and the provider
 * proves who they are there. The email addresses don't have to match.
 */
export function SsoLinkSettings() {
  const [status, setStatus] = useState<SsoLinkStatus | null>(null)
  const [password, setPassword] = useState('')
  const [totpCode, setTotpCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    getSsoLinkStatus()
      .then((loaded) => {
        if (!cancelled) setStatus(loaded)
      })
      .catch(() => {
        // An older hub has no such route. Saying nothing beats showing a
        // section whose only button can't work.
        if (!cancelled) setStatus({ configured: false, linked: false, issuer: null })
      })
    return () => {
      cancelled = true
    }
  }, [])

  if (status === null || !status.configured) return null

  async function handleLink(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const { url } = await startSsoLink({
        ...(password ? { password } : {}),
        ...(totpCode.trim() ? { totpCode: totpCode.trim() } : {}),
      })
      setPassword('')
      setTotpCode('')
      // A full navigation: the provider needs the browser, and the
      // callback brings it back here with the outcome.
      window.location.assign(url)
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  return (
    <SectionCard
      title="Single sign-on"
      description={
        status.linked
          ? 'This account is linked to your identity provider, so you can sign in through it.'
          : 'This account isn’t linked to your identity provider yet. Link it now and you’ll be able to sign in through the provider — which a workspace administrator will need you to do before they can require single sign-on.'
      }
      actions={
        <div className="settings-inline-row">
          <Tag tone={status.linked ? 'ok' : 'neutral'}>
            {status.linked ? 'Linked' : 'Not linked'}
          </Tag>
          <Hint text="Linking binds your identity provider account to this one, so you can sign in either way. The hub won't do this by matching email addresses — a matching address isn't proof the account is yours — which is why it happens here, while you're signed in." />
        </div>
      }
    >
      {status.linked ? null : (
        <form className="member-form account-form" onSubmit={handleLink} aria-label="Link single sign-on">
          <div className="field">
            <label htmlFor="sso-link-password">Current password</label>
            <input
              id="sso-link-password"
              type="password"
              value={password}
              autoComplete="current-password"
              spellCheck={false}
              disabled={busy}
              onChange={(event) => {
                setPassword(event.target.value)
                setError('')
              }}
            />
            <span className="muted small">
              Linking adds a way to sign in, so a signed-in browser on its own isn&apos;t enough.
              An account with no hub password leaves this blank and needs a sign-in from the last
              ten minutes instead.
            </span>
          </div>
          <div className="field">
            <label htmlFor="sso-link-totp">Authenticator code, if you have one</label>
            <input
              id="sso-link-totp"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              value={totpCode}
              placeholder="6-digit code or recovery code"
              disabled={busy}
              onChange={(event) => {
                setTotpCode(event.target.value)
                setError('')
              }}
            />
          </div>
          {error ? <Banner tone="danger">{error}</Banner> : null}
          <div className="member-form-actions">
            <button type="submit" className="primary" disabled={busy}>
              {busy ? 'Taking you to your provider…' : 'Link single sign-on'}
            </button>
            <span className="muted small">
              You&apos;ll sign in at {status.issuer ?? 'your identity provider'} and come
              straight back. Your password keeps working.
            </span>
          </div>
        </form>
      )}
    </SectionCard>
  )
}
