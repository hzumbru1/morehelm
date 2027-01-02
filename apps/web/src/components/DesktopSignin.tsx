import { useEffect, useState } from 'react'
import { errorMessage, request } from '../api.js'
import { isMoreHelmDesktop, startBrowserSignin } from '../desktop-bridge.js'
import {
  forgetSigninRequest,
  matchCode,
  pendingSigninChallenge,
  rememberSigninRequest,
  signinLink,
} from '../desktop-signin.js'
import { Banner, Button, ButtonGroup, Dialog } from '../ui/index.js'

rememberSigninRequest()

const post = <T,>(path: string, body: object): Promise<T> =>
  request<T>(path, { method: 'POST', body: JSON.stringify(body) })

/** On the app's sign-in screen: hand sign-in to the system browser. */
export function DesktopBrowserSignin() {
  const [code, setCode] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    const finish = (event: Event) => {
      const detail = (event as CustomEvent<{ code: string; verifier: string }>).detail
      post('/api/auth/desktop/exchange', detail)
        .then(() => window.location.reload())
        .catch((err: unknown) => setError(errorMessage(err)))
    }
    window.addEventListener('morehelm:desktop-signin', finish)
    return () => window.removeEventListener('morehelm:desktop-signin', finish)
  }, [])

  if (!isMoreHelmDesktop()) return null
  return (
    <div className="stack desktop-browser-signin">
      <Button
        variant="secondary"
        onClick={() => {
          setError('')
          startBrowserSignin()
            .then((challenge) => setCode(matchCode(challenge)))
            .catch((err: unknown) => setError(errorMessage(err)))
        }}
      >
        Sign in with your browser
      </Button>
      {code ? (
        <Banner tone="accent">
          Finish in your browser. Check that it shows the code <strong>{code}</strong>.
        </Banner>
      ) : null}
      {error ? <Banner tone="danger">{error}</Banner> : null}
    </div>
  )
}

/** In the browser, once signed in: confirm that the app may sign in too. */
export function DesktopSigninConfirm() {
  const [challenge, setChallenge] = useState(() => (isMoreHelmDesktop() ? null : pendingSigninChallenge()))
  const [link, setLink] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  if (!challenge) return null

  const close = () => {
    forgetSigninRequest()
    setChallenge(null)
  }

  async function confirm(value: string) {
    setBusy(true)
    setError('')
    try {
      const { code } = await post<{ code: string }>('/api/auth/desktop/code', { challenge: value })
      forgetSigninRequest()
      setLink(signinLink(code))
      window.location.assign(signinLink(code))
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => (open ? undefined : close())}
      title="Sign in the Desktop app?"
      size="sm"
      footer={
        <ButtonGroup>
          <Button variant="ghost" onClick={close}>
            {link ? 'Close' : 'Cancel'}
          </Button>
          {link ? null : (
            <Button variant="primary" disabled={busy} onClick={() => void confirm(challenge)}>
              {busy ? 'Working…' : 'Sign in the app'}
            </Button>
          )}
        </ButtonGroup>
      }
    >
      {link ? (
        <p>
          Return to the app. If it did not open, <a href={link}>open it here</a> within 2 minutes.
        </p>
      ) : (
        <>
          <p>
            The app should be showing the code <strong>{matchCode(challenge)}</strong>.
          </p>
          <p className="muted small">If you did not just choose “Sign in with your browser” there, cancel.</p>
        </>
      )}
      {error ? <Banner tone="danger">{error}</Banner> : null}
    </Dialog>
  )
}
