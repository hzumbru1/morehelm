import { useEffect, useRef, useState } from 'react'
import type { Device } from '@overseeker/shared'
import {
  ApiError,
  createConversation,
  errorMessage,
  getSession,
  isRunnableDevice,
  listDevices,
  sendPrompt,
} from '../api.js'
import {
  LAST_DEVICE_STORAGE_KEY,
  QUICK_ENTRY_CLOSE_PATH,
  QUICK_ENTRY_SIGNIN_PATH,
  conversationDeepLink,
  pickDefaultDeviceId,
} from '../quick-entry.js'
import { initTheme, subscribeThemeChange } from '../theme/themeEngine.js'
import { Banner, Button, Popover } from '../ui/index.js'

/**
 * The desktop shell's quick-entry page (docs/desktop-shell.md, "Quick
 * entry"). Rendered by main.tsx instead of the full app when the hub is
 * loaded with `?quick=1` in the shell's small prompt window.
 *
 * Everything runs through the hub's normal API with this webview's
 * existing session — the same cookie the main window uses — so there is
 * no second login for any sign-in type. Success, dismissal and the
 * sign-in detour are reported to the shell by navigating to the targets
 * documented in quick-entry.ts; the shell intercepts them.
 *
 * Failure honesty: an unreachable hub or an expired session is stated
 * plainly, and the typed prompt is never cleared by a failure — it stays
 * in the field until a submit actually goes through.
 */

type LoadState =
  | { status: 'loading' }
  | { status: 'ready' }
  | { status: 'signed-out' }
  | { status: 'unreachable' }
  | { status: 'failed'; message: string }

function classifyLoadError(err: unknown): LoadState {
  if (err instanceof ApiError && err.status === 401) return { status: 'signed-out' }
  if (err instanceof ApiError && err.status === 0) return { status: 'unreachable' }
  return { status: 'failed', message: errorMessage(err) }
}

function readStoredDeviceId(): string | null {
  try {
    return window.localStorage.getItem(LAST_DEVICE_STORAGE_KEY)
  } catch {
    return null
  }
}

function storeDeviceId(deviceId: string): void {
  try {
    window.localStorage.setItem(LAST_DEVICE_STORAGE_KEY, deviceId)
  } catch {
    /* storage is a convenience here, never a requirement */
  }
}

function openMainWindow(): void {
  window.location.assign(QUICK_ENTRY_SIGNIN_PATH)
}

export function QuickEntry() {
  const [load, setLoad] = useState<LoadState>({ status: 'loading' })
  const [devices, setDevices] = useState<Device[]>([])
  const [deviceId, setDeviceId] = useState<string | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [text, setText] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const pickerOpenRef = useRef(false)
  pickerOpenRef.current = pickerOpen
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  // A conversation created by a submit whose prompt failed to send: a
  // retry sends the prompt to it instead of creating a duplicate.
  const pendingConversationRef = useRef<string | null>(null)

  async function reload() {
    setLoad({ status: 'loading' })
    try {
      const session = await getSession()
      const loaded = (await listDevices()).filter((device) =>
        isRunnableDevice(device, session.user.id),
      )
      setDevices(loaded)
      setDeviceId((current) =>
        current && loaded.some((device) => device.id === current)
          ? current
          : pickDefaultDeviceId(loaded, readStoredDeviceId()),
      )
      setLoad({ status: 'ready' })
    } catch (err) {
      setLoad(classifyLoadError(err))
    }
  }

  useEffect(() => {
    initTheme()
    const unsubTheme = subscribeThemeChange(() => undefined)
    void reload()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (pickerOpenRef.current) {
        setPickerOpen(false)
        return
      }
      window.location.assign(QUICK_ENTRY_CLOSE_PATH)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      unsubTheme()
      window.removeEventListener('keydown', onKeyDown)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (load.status === 'ready') textareaRef.current?.focus()
  }, [load.status])

  async function submit() {
    const prompt = text.trim()
    if (!prompt || !deviceId || submitting || load.status !== 'ready') return
    setSubmitting(true)
    setSubmitError('')
    try {
      let conversationId = pendingConversationRef.current
      if (!conversationId) {
        const conversation = await createConversation({ deviceId, harness: 'opencode' })
        conversationId = conversation.id
        pendingConversationRef.current = conversationId
      }
      await sendPrompt(conversationId, prompt)
      pendingConversationRef.current = null
      storeDeviceId(deviceId)
      // Hand off to the shell: it hides this window and opens the
      // conversation in the main window.
      window.location.assign(conversationDeepLink(conversationId))
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        // The session expired between load and submit. The prompt stays
        // in the field; the sign-in detour is offered below.
        setLoad({ status: 'signed-out' })
      } else if (err instanceof ApiError && err.status === 0) {
        setSubmitError(
          'Cannot reach the hub — your prompt is still here. Check the hub is running, then try again.',
        )
      } else {
        setSubmitError(errorMessage(err))
      }
      setSubmitting(false)
    }
  }

  const selectedDevice = devices.find((device) => device.id === deviceId) ?? null
  const ready = load.status === 'ready'
  const canSubmit = ready && Boolean(selectedDevice) && text.trim().length > 0 && !submitting

  return (
    <div className="quick-entry">
      <div className="qe-head">
        <span className="qe-title">Quick Entry</span>
        <div className="qe-picker">
          <Popover
            open={pickerOpen}
            onOpenChange={setPickerOpen}
            side="bottom"
            align="end"
            ariaLabel="Device"
            className="qe-picker-popover popover"
            trigger={
              <button
                type="button"
                className="qe-picker-button"
                aria-haspopup="listbox"
                disabled={!ready || devices.length === 0}
              >
                <span>{selectedDevice ? selectedDevice.name : 'No device'}</span>
                <span className="qe-picker-caret" aria-hidden="true">
                  ▾
                </span>
              </button>
            }
          >
            <ul className="qe-picker-list" role="listbox" aria-label="Device">
              {devices.map((device) => (
                <li key={device.id} role="option" aria-selected={device.id === deviceId}>
                  <button
                    type="button"
                    className={device.id === deviceId ? 'qe-device selected' : 'qe-device'}
                    onClick={() => {
                      // A different device means a pending half-submitted
                      // conversation (created on the old device) no longer
                      // matches the picker — drop it and start fresh.
                      pendingConversationRef.current = null
                      setDeviceId(device.id)
                      setPickerOpen(false)
                      textareaRef.current?.focus()
                    }}
                  >
                    <span>{device.name}</span>
                    <span className="qe-device-kind">{device.kind}</span>
                  </button>
                </li>
              ))}
            </ul>
          </Popover>
        </div>
      </div>

      <textarea
        ref={textareaRef}
        className="qe-input"
        rows={3}
        autoFocus
        placeholder="Ask Overseeker anything…"
        value={text}
        disabled={!ready}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            void submit()
          }
        }}
      />

      {submitError ? (
        <Banner tone="danger" role="alert">
          {submitError}
        </Banner>
      ) : null}

      {load.status === 'loading' ? <p className="qe-note">Loading…</p> : null}

      {load.status === 'signed-out' ? (
        <Banner
          tone="warn"
          action={
            <Button variant="primary" size="sm" onClick={openMainWindow}>
              Open Overseeker to sign in
            </Button>
          }
        >
          You are not signed in to this hub, so quick entry cannot start a conversation. Your
          prompt stays in the box above — sign in, then summon quick entry again.
        </Banner>
      ) : null}

      {load.status === 'unreachable' ? (
        <Banner
          tone="warn"
          action={
            <div className="qe-actions">
              <Button variant="primary" size="sm" onClick={() => void reload()}>
                Retry
              </Button>
              <Button variant="secondary" size="sm" onClick={openMainWindow}>
                Open Overseeker
              </Button>
            </div>
          }
        >
          Cannot reach the hub from this window. Check that the hub is running, then retry — your
          prompt stays in the box above either way.
        </Banner>
      ) : null}

      {load.status === 'failed' ? (
        <Banner
          tone="danger"
          role="alert"
          action={
            <Button variant="primary" size="sm" onClick={() => void reload()}>
              Retry
            </Button>
          }
        >
          Quick entry could not load: {load.message}
        </Banner>
      ) : null}

      {ready && devices.length === 0 ? (
        <Banner
          tone="warn"
          action={
            <Button variant="primary" size="sm" onClick={openMainWindow}>
              Open Overseeker to add a device
            </Button>
          }
        >
          No devices are registered on this hub yet, so there is nowhere to run a prompt.
        </Banner>
      ) : null}

      <div className="qe-foot">
        <span className="qe-hint">
          Enter to send · Shift+Enter for a new line · Esc to dismiss
        </span>
        <Button
          variant="primary"
          size="sm"
          className="qe-primary"
          disabled={!canSubmit}
          onClick={() => void submit()}
        >
          {submitting ? 'Sending…' : 'Send'}
        </Button>
      </div>
    </div>
  )
}
