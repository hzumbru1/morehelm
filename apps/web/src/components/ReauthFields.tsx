import { useEffect, useState } from 'react'
import { getTotpStatus } from '../api.js'
import { Banner } from '../ui/index.js'

/**
 * Fresh re-authentication inputs for an action a session cookie alone must
 * not authorize (minting a SCIM token, repointing the email provider).
 *
 * The server decides what counts — password plus a two-factor code when
 * the account has them, or a sign-in from the last 10 minutes for an
 * SSO-only account — so this only collects whatever the account actually
 * has and explains the SSO case instead of showing a password box that
 * could never work.
 */
export function ReauthFields({
  idPrefix,
  action,
  password,
  onPassword,
  totpCode,
  onTotpCode,
}: {
  idPrefix: string
  /** What the proof is for, as a clause: "create a SCIM token". */
  action: string
  password: string
  onPassword: (value: string) => void
  totpCode: string
  onTotpCode: (value: string) => void
}) {
  const [status, setStatus] = useState<{ enabled: boolean; ssoOnly?: boolean } | null>(null)
  useEffect(() => {
    let active = true
    void getTotpStatus()
      .then((next) => {
        if (active) setStatus(next)
      })
      .catch(() => {
        if (active) setStatus(null)
      })
    return () => {
      active = false
    }
  }, [])

  return (
    <>
      {status?.ssoOnly ? (
        <Banner tone="accent">
          Your account signs in through an identity provider, so there&apos;s no hub password to
          re-enter. To {action}, your sign-in must be from the last 10 minutes — if yours is
          older, sign out, sign back in, and return here.
        </Banner>
      ) : (
        <div className="field">
          <label htmlFor={`${idPrefix}-password`}>Your current password</label>
          <input
            id={`${idPrefix}-password`}
            type="password"
            value={password}
            autoComplete="current-password"
            onChange={(event) => onPassword(event.target.value)}
          />
          <span className="instance-field-note">
            Required to {action}. A signed-in session on its own isn&apos;t enough for this.
          </span>
        </div>
      )}
      {status?.enabled ? (
        <div className="field">
          <label htmlFor={`${idPrefix}-totp`}>Two-factor code</label>
          <input
            id={`${idPrefix}-totp`}
            type="text"
            value={totpCode}
            autoComplete="one-time-code"
            inputMode="numeric"
            onChange={(event) => onTotpCode(event.target.value)}
          />
          <span className="instance-field-note">
            Each code works once, so wait for the next one if you just used it.
          </span>
        </div>
      ) : null}
    </>
  )
}
