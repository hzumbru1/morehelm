import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import {
  MAX_USER_INSTRUCTIONS_LENGTH,
  RESPONSE_STYLES,
  type ResponseStyle,
} from '@overseeker/shared'
import { errorMessage, getUserInstructions, updateUserInstructions } from '../api.js'
import { Banner, SectionCard } from '../ui/index.js'
import { Hint } from './Hint.js'

const STYLE_LABELS: Record<ResponseStyle, string> = {
  default: 'Default (balanced)',
  concise: 'Concise (brief, no filler)',
  explanatory: 'Explanatory (step-by-step reasoning)',
  formal: 'Formal (polished executive prose)',
  direct: 'Direct (bottom line first, candid)',
}

/**
 * Per-user custom instructions & response style presets.
 * Lives alongside Cross-chat memory in Account while staying a separate store.
 */
export function InstructionsManager() {
  const [loaded, setLoaded] = useState(false)
  const [instructions, setInstructions] = useState('')
  const [responseStyle, setResponseStyle] = useState<ResponseStyle>('default')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    let active = true
    void getUserInstructions()
      .then((profile) => {
        if (!active) return
        setInstructions(profile.instructions)
        setResponseStyle(profile.responseStyle)
        setLoaded(true)
      })
      .catch((err: unknown) => {
        if (!active) return
        setError(errorMessage(err))
        setLoaded(true)
      })
    return () => {
      active = false
    }
  }, [])

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const saved = await updateUserInstructions({ instructions, responseStyle })
      setInstructions(saved.instructions)
      setResponseStyle(saved.responseStyle)
      setNotice('Custom instructions and response style saved.')
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <SectionCard
      title="Custom instructions & response style"
      ariaLabel="Custom instructions and response styles"
      description="Describe how you want the assistant to work with you and optionally choose a default response style preset."
      actions={
        <Hint text="Explicit working rules applied to every new conversation across all your devices. Stored separately from cross-chat memory." />
      }
    >
      {!loaded ? (
        <p className="muted small settings-zero-margin">Loading instructions…</p>
      ) : (
        <form className="member-form account-form" onSubmit={handleSave}>
          <div className="field">
            <label htmlFor="account-response-style">Response style</label>
            <select
              id="account-response-style"
              value={responseStyle}
              disabled={busy}
              onChange={(e) => {
                setResponseStyle(e.target.value as ResponseStyle)
                setNotice('')
              }}
            >
              {RESPONSE_STYLES.map((style) => (
                <option key={style} value={style}>
                  {STYLE_LABELS[style]}
                </option>
              ))}
            </select>
          </div>
          <div className="field field-wide">
            <label htmlFor="account-custom-instructions">How I want you to work</label>
            <textarea
              id="account-custom-instructions"
              rows={4}
              value={instructions}
              maxLength={MAX_USER_INSTRUCTIONS_LENGTH}
              placeholder="e.g. Always explain breaking changes before editing. Prefer small commits and explicit error handling."
              disabled={busy}
              onChange={(e) => {
                setInstructions(e.target.value)
                setNotice('')
              }}
            />
            <span className="muted small">
              {instructions.length} / {MAX_USER_INSTRUCTIONS_LENGTH} characters
            </span>
          </div>
          <div className="member-form-actions">
            <button type="submit" className="primary" disabled={busy}>
              {busy ? 'Saving…' : 'Save instructions'}
            </button>
          </div>
        </form>
      )}

      {error ? <Banner tone="danger">{error}</Banner> : null}
      {notice ? <Banner tone="ok">{notice}</Banner> : null}
    </SectionCard>
  )
}
