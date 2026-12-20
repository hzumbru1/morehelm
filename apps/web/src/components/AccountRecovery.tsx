import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import type { SessionUser } from '@overseeker/shared'
import {
  completeRecovery,
  errorMessage,
  inspectRecovery,
  startRecoveryTotpSetup,
} from '../api.js'
import type { RecoveryInspection } from '../api.js'
import { Banner, Button } from '../ui/index.js'

interface AccountRecoveryProps {
  token: string
  onAuthenticated: (session: SessionUser) => void
  onDone: () => void
}

const MIN_PASSWORD_LENGTH = 12
const MAX_PASSWORD_LENGTH = 256

/**
 * The member's side of an admin-issued recovery. The server says what
 * this particular link demands — a surviving-factor proof, a new password,
 * fresh authenticator enrollment — and nothing here is optional when it's
 * asked for: the account stays on hold until the whole thing is finished.
 */
export function AccountRecovery({ token, onAuthenticated, onDone }: AccountRecoveryProps) {
  const [inspection, setInspection] = useState<RecoveryInspection | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [currentPassword, setCurrentPassword] = useState('')
  const [proofCode, setProofCode] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [setup, setSetup] = useState<{ secretBase32: string; otpauthUri: string } | null>(null)
  const [enrollmentCode, setEnrollmentCode] = useState('')
  const [finished, setFinished] = useState<{
    session: SessionUser | null
    recoveryCodes: string[] | null
  } | null>(null)

  useEffect(() => {
    let cancelled = false
    void inspectRecovery(token)
      .then((result) => {
        if (!cancelled) setInspection(result)
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err))
      })
    return () => {
      cancelled = true
    }
  }, [token])

  async function handleSetup() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      setSetup(await startRecoveryTotpSetup(token, currentPassword))
      setEnrollmentCode('')
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !inspection) return
    if (inspection.requiresNewPassword) {
      if (
        newPassword.length < MIN_PASSWORD_LENGTH ||
        newPassword.length > MAX_PASSWORD_LENGTH
      ) {
        setError(
          `Password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`,
        )
        return
      }
      if (newPassword !== confirm) {
        setError('The two passwords do not match.')
        return
      }
    }
    setBusy(true)
    setError('')
    try {
      const result = await completeRecovery(token, {
        ...(inspection.requiresNewPassword ? { newPassword } : {}),
        ...(inspection.proof === 'password' ? { currentPassword } : {}),
        ...(inspection.proof === 'totp' ? { proofTotpCode: proofCode.trim() } : {}),
        ...(inspection.requiresTotpEnrollment
          ? { enrollmentCode: enrollmentCode.trim() }
          : {}),
      })
      setFinished(result)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  if (finished) {
    return (
      <div className="stack">
        <Banner tone="ok" role="status">
          Your account is recovered.
          {finished.session
            ? ' You are signed in.'
            : ' Sign in through single sign-on with your new authenticator.'}
        </Banner>
        {finished.recoveryCodes ? (
          <div className="field">
            <span>
              <strong>Recovery codes</strong> — save these somewhere safe. Each works once, and
              they are never shown again.
            </span>
            <pre className="auth-recovery-codes">{finished.recoveryCodes.join('\n')}</pre>
          </div>
        ) : null}
        <Button
          variant="primary"
          onClick={() => (finished.session ? onAuthenticated(finished.session) : onDone())}
        >
          {finished.session ? 'Continue' : 'Back to sign in'}
        </Button>
      </div>
    )
  }

  if (!inspection) {
    return (
      <div className="stack">
        {error ? (
          <>
            <Banner tone="danger" role="alert">
              {error}
            </Banner>
            <p className="muted small">
              Recovery links work once and expire after a few hours. Ask an administrator to issue
              a new one.
            </p>
            <Button variant="ghost" onClick={onDone}>
              Back to sign in
            </Button>
          </>
        ) : (
          <p className="muted small">Checking your recovery link…</p>
        )}
      </div>
    )
  }

  const needsSetup = inspection.requiresTotpEnrollment && setup === null

  return (
    <form className="stack" onSubmit={handleSubmit}>
      <Banner tone="accent">
        An administrator started recovery for <strong>{inspection.email}</strong>. You can&apos;t
        sign in again until you finish here — nobody else can finish it for you, and the
        administrator never sees what you choose.
      </Banner>

      {inspection.proof === 'password' ? (
        <div className="field">
          <label htmlFor="recovery-current-password">Your current password</label>
          <input
            id="recovery-current-password"
            type="password"
            value={currentPassword}
            autoComplete="current-password"
            onChange={(event) => setCurrentPassword(event.target.value)}
          />
        </div>
      ) : null}

      {inspection.proof === 'totp' ? (
        <div className="field">
          <label htmlFor="recovery-proof-code">Authenticator or recovery code</label>
          <input
            id="recovery-proof-code"
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            value={proofCode}
            placeholder="123456"
            onChange={(event) => setProofCode(event.target.value)}
          />
        </div>
      ) : null}

      {inspection.requiresNewPassword ? (
        <>
          <div className="field">
            <label htmlFor="recovery-new-password">New password</label>
            <input
              id="recovery-new-password"
              type="password"
              value={newPassword}
              autoComplete="new-password"
              minLength={MIN_PASSWORD_LENGTH}
              maxLength={MAX_PASSWORD_LENGTH}
              onChange={(event) => setNewPassword(event.target.value)}
            />
            <p className="muted small auth-field-hint">
              Use {MIN_PASSWORD_LENGTH}–{MAX_PASSWORD_LENGTH} characters.
            </p>
          </div>
          <div className="field">
            <label htmlFor="recovery-confirm">Confirm new password</label>
            <input
              id="recovery-confirm"
              type="password"
              value={confirm}
              autoComplete="new-password"
              onChange={(event) => setConfirm(event.target.value)}
            />
          </div>
        </>
      ) : null}

      {inspection.requiresTotpEnrollment ? (
        setup === null ? (
          <div className="field">
            <span className="small">
              Two-factor authentication was reset, so you&apos;ll enroll a new authenticator before
              you&apos;re back in.
            </span>
            <Button
              variant="secondary"
              disabled={busy || (inspection.proof === 'password' && !currentPassword)}
              onClick={() => void handleSetup()}
            >
              {busy ? 'Working…' : 'Set up authenticator'}
            </Button>
          </div>
        ) : (
          <>
            <div className="field">
              <span className="small">Add this secret to your authenticator app:</span>
              <code className="auth-secret-code">{setup.secretBase32}</code>
              <span className="muted small">
                URI: <code className="auth-secret-code">{setup.otpauthUri}</code>
              </span>
            </div>
            <div className="field">
              <label htmlFor="recovery-enrollment-code">Code from the new authenticator</label>
              <input
                id="recovery-enrollment-code"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                value={enrollmentCode}
                placeholder="123456"
                onChange={(event) => setEnrollmentCode(event.target.value)}
              />
            </div>
          </>
        )
      ) : null}

      {error ? (
        <Banner tone="danger" role="alert">
          {error}
        </Banner>
      ) : null}

      <Button type="submit" variant="primary" disabled={busy || needsSetup}>
        {busy ? 'Working…' : 'Finish recovery'}
      </Button>
      <Button variant="ghost" disabled={busy} onClick={onDone}>
        Back to sign in
      </Button>
    </form>
  )
}
