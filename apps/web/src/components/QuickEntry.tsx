import { useEffect, useMemo, useRef, useState } from 'react'
import type { ClipboardEvent, DragEvent } from 'react'
import type { Device, DeviceProviders, HarnessId } from '@morehelm/shared'
import { modelFactsLine, modelOptionSuffix } from '@morehelm/shared'
import {
  ATTACHMENT_ACCEPT,
  ApiError,
  consumePendingScreenshot,
  createConversation,
  errorMessage,
  getDeviceProviders,
  getSession,
  isRunnableDevice,
  listDevices,
  listMcpServers,
  sendPrompt,
  uploadAttachment,
} from '../api.js'
import { defaultEnabledMcpNames } from '../composer-defaults.js'
import { loadConnectedApps } from './composerTools.js'
import {
  LAST_DEVICE_STORAGE_KEY,
  QUICK_ENTRY_CLOSE_PATH,
  QUICK_ENTRY_SCREENSHOT_PATH,
  QUICK_ENTRY_SIGNIN_PATH,
  conversationDeepLink,
  pickDefaultDeviceId,
  readStoredModelForDevice,
  storeModelForDevice,
} from '../quick-entry.js'
import { listingFor } from '../default-models.js'
import { initTheme, subscribeThemeChange } from '../theme/themeEngine.js'
import { Banner, Button, Popover } from '../ui/index.js'

/**
 * Context-Aware Desktop Quick Entry (`?quick=1`).
 *
 * Rendered by main.tsx instead of the full app when loaded in the desktop
 * shell's global shortcut window (Cmd/Ctrl+Shift+O). Supports:
 * - Compact Device & Model selector (remembering last choice per device)
 * - Paste (Cmd/Ctrl+V) and drag-and-drop image/file attachments with inline
 *   preview chips (uploaded to the new conversation before sending)
 * - One-click "Capture screen" (desktop Tauri `capture_and_open_screenshot`
 *   via zero-IPC sentinel handoff, with browser `getDisplayMedia` fallback)
 *   and "Paste clipboard" quick context pills
 */

const MAX_QUICK_ATTACHMENTS = 5

type LoadState =
  | { status: 'loading' }
  | { status: 'ready' }
  | { status: 'signed-out' }
  | { status: 'unreachable' }
  | { status: 'failed'; message: string }

interface QueuedQuickFile {
  id: string
  file: File
  previewUrl: string | null
}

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

function isTauriDesktopShell(): boolean {
  if (typeof window === 'undefined') return false
  const win = window as unknown as Record<string, unknown>
  if ('__TAURI_INTERNALS__' in win || '__TAURI__' in win) return true
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''
  return /Tauri|MoreHelm/i.test(ua)
}

function shortModelLabel(modelId: string): string {
  const idx = modelId.lastIndexOf('/')
  return idx >= 0 ? modelId.slice(idx + 1) : modelId
}

function formatQuickFileSize(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} B`
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`
}

function makeQueuedFile(file: File): QueuedQuickFile {
  const isImage = file.type.startsWith('image/')
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    file,
    previewUrl: isImage ? URL.createObjectURL(file) : null,
  }
}

export function QuickEntry() {
  const [load, setLoad] = useState<LoadState>({ status: 'loading' })
  const [devices, setDevices] = useState<Device[]>([])
  const [deviceId, setDeviceId] = useState<string | null>(null)
  const [listing, setListing] = useState<DeviceProviders | null>(null)
  const providers = listingFor(listing, deviceId)
  const [modelsLoading, setModelsLoading] = useState(false)
  const [model, setModel] = useState('')
  const [pickerOpen, setPickerOpen] = useState(false)
  const [text, setText] = useState('')
  const [attachments, setAttachments] = useState<QueuedQuickFile[]>([])
  const [dragOver, setDragOver] = useState(false)
  const [contextBusy, setContextBusy] = useState(false)
  const [contextNotice, setContextNotice] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const pickerOpenRef = useRef(false)
  pickerOpenRef.current = pickerOpen
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const attachmentsRef = useRef<QueuedQuickFile[]>([])
  attachmentsRef.current = attachments
  // A conversation created by a submit whose upload or prompt failed: a retry
  // reuses it (and any already-uploaded attachment ids) instead of duplicating.
  const pendingConversationRef = useRef<{
    id: string
    uploadedMap: Map<string, string>
  } | null>(null)
  const consumedScreenshotIdsRef = useRef<Set<string>>(new Set())

  function enqueueFiles(incoming: File[]) {
    if (incoming.length === 0) return
    setSubmitError('')
    setContextNotice('')
    setAttachments((current) => {
      const remaining = Math.max(0, MAX_QUICK_ATTACHMENTS - current.length)
      if (remaining === 0) {
        setContextNotice(`At most ${MAX_QUICK_ATTACHMENTS} files can be attached at once.`)
        return current
      }
      const next = incoming.slice(0, remaining).map(makeQueuedFile)
      if (incoming.length > remaining) {
        setContextNotice(`Attached ${remaining} file(s) (maximum ${MAX_QUICK_ATTACHMENTS}).`)
      }
      return [...current, ...next]
    })
    textareaRef.current?.focus()
  }

  function removeAttachment(id: string) {
    setAttachments((current) => {
      const target = current.find((item) => item.id === id)
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl)
      return current.filter((item) => item.id !== id)
    })
  }

  async function attachStagedScreenshot(screenshotId: string) {
    if (!screenshotId || consumedScreenshotIdsRef.current.has(screenshotId)) return
    consumedScreenshotIdsRef.current.add(screenshotId)
    setContextBusy(true)
    setContextNotice('')
    try {
      const file = await consumePendingScreenshot(screenshotId)
      enqueueFiles([file])
    } catch (err) {
      setSubmitError(errorMessage(err))
    } finally {
      setContextBusy(false)
    }
  }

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

    // Pick up staged screenshot handoff from URL (`?quick=1&screenshot=<id>`)
    // or live desktop CustomEvent (`morehelm:screenshot`).
    const params = new URLSearchParams(window.location.search)
    const initialShot = params.get('screenshot')?.trim()
    if (initialShot) {
      void attachStagedScreenshot(initialShot)
    }
    const onDesktopScreenshot = (event: Event) => {
      const detail = (event as CustomEvent<{ id?: string }>).detail
      if (detail?.id) void attachStagedScreenshot(detail.id)
    }
    window.addEventListener('morehelm:screenshot', onDesktopScreenshot)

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
      window.removeEventListener('morehelm:screenshot', onDesktopScreenshot)
      window.removeEventListener('keydown', onKeyDown)
      for (const item of attachmentsRef.current) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Load models whenever the selected device changes, restoring last model choice.
  useEffect(() => {
    if (!deviceId || load.status !== 'ready') {
      setListing(null)
      setModelsLoading(false)
      return
    }
    let cancelled = false
    const storedModel = readStoredModelForDevice(deviceId)
    setModel(storedModel)
    setModelsLoading(true)
    getDeviceProviders(deviceId)
      .then((loaded) => {
        if (cancelled) return
        setListing(loaded)
        if (storedModel) {
          const stillAvailable = loaded.providers.some((p) =>
            p.models.some((candidate) => candidate.id === storedModel),
          )
          if (!stillAvailable) setModel('')
        }
      })
      .catch(() => {
        if (!cancelled) setListing(null)
      })
      .finally(() => {
        if (!cancelled) setModelsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [deviceId, load.status])

  useEffect(() => {
    if (load.status === 'ready') textareaRef.current?.focus()
  }, [load.status])

  const defaultModel = providers?.chatDefault?.model ?? providers?.defaultModel
  const chosenModel = useMemo(() => {
    const target = model || defaultModel
    if (!target) return null
    return (
      (providers?.providers ?? [])
        .flatMap((provider) => provider.models)
        .find((candidate) => candidate.id === target) ?? null
    )
  }, [model, defaultModel, providers])

  async function handleCaptureScreen() {
    if (submitting || contextBusy || load.status !== 'ready') return
    setSubmitError('')
    setContextNotice('')
    // In the Tauri desktop shell, navigate to the zero-IPC screenshot sentinel
    // so `quick_entry.rs` hides this window, calls `capture_and_open_screenshot`,
    // and delivers the captured PNG right back into this draft.
    if (isTauriDesktopShell() || !navigator.mediaDevices?.getDisplayMedia) {
      if (isTauriDesktopShell()) {
        window.location.assign(QUICK_ENTRY_SCREENSHOT_PATH)
        return
      }
      setContextNotice('Screen capture requires the desktop app or a browser with display capture.')
      return
    }
    setContextBusy(true)
    let stream: MediaStream | null = null
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
      const video = document.createElement('video')
      video.srcObject = stream
      video.muted = true
      await video.play()
      const canvas = document.createElement('canvas')
      canvas.width = video.videoWidth || 1280
      canvas.height = video.videoHeight || 720
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('Could not initialize screenshot canvas')
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
      if (!blob) throw new Error('Could not encode screenshot PNG')
      const file = new File([blob], `screen-${Date.now()}.png`, { type: 'image/png' })
      enqueueFiles([file])
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'NotAllowedError')) {
        setSubmitError(errorMessage(err))
      }
    } finally {
      if (stream) {
        for (const track of stream.getTracks()) track.stop()
      }
      setContextBusy(false)
    }
  }

  async function handlePasteClipboard() {
    if (submitting || contextBusy || load.status !== 'ready') return
    setSubmitError('')
    setContextNotice('')
    const clipboard = navigator.clipboard
    if (!clipboard) {
      setContextNotice('Press Cmd/Ctrl+V in the box to paste directly.')
      textareaRef.current?.focus()
      return
    }
    setContextBusy(true)
    try {
      if (typeof clipboard.read === 'function') {
        const items = await clipboard.read()
        const imageFiles: File[] = []
        let pastedText = ''
        for (const item of items) {
          const imageType = item.types.find((t) =>
            t === 'image/png' || t === 'image/jpeg' || t === 'image/webp' || t === 'image/gif',
          )
          if (imageType) {
            const blob = await item.getType(imageType)
            const ext = imageType.split('/')[1] || 'png'
            imageFiles.push(new File([blob], `clipboard-${Date.now()}.${ext}`, { type: imageType }))
            continue
          }
          if (!pastedText && item.types.includes('text/plain')) {
            const textBlob = await item.getType('text/plain')
            pastedText = (await textBlob.text()).trim()
          }
        }
        if (imageFiles.length > 0) {
          enqueueFiles(imageFiles)
          return
        }
        if (pastedText) {
          setText((prev) => (prev.trim() ? `${prev.trimEnd()}\n${pastedText}` : pastedText))
          textareaRef.current?.focus()
          return
        }
      }
      if (typeof clipboard.readText === 'function') {
        const pastedText = (await clipboard.readText()).trim()
        if (pastedText) {
          setText((prev) => (prev.trim() ? `${prev.trimEnd()}\n${pastedText}` : pastedText))
          textareaRef.current?.focus()
          return
        }
      }
      setContextNotice('Clipboard is empty.')
    } catch {
      setContextNotice('Press Cmd/Ctrl+V in the prompt box to paste clipboard text or images.')
      textareaRef.current?.focus()
    } finally {
      setContextBusy(false)
    }
  }

  function handleTextareaPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const dt = event.clipboardData
    if (!dt) return
    const files: File[] = []
    if (dt.files && dt.files.length > 0) {
      files.push(...Array.from(dt.files))
    } else if (dt.items) {
      for (const item of Array.from(dt.items)) {
        if (item.kind === 'file') {
          const file = item.getAsFile()
          if (file) files.push(file)
        }
      }
    }
    if (files.length > 0) {
      event.preventDefault()
      enqueueFiles(files)
    }
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    if (!dragOver) setDragOver(true)
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
    setDragOver(false)
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    setDragOver(false)
    const dropped = Array.from(event.dataTransfer?.files ?? [])
    if (dropped.length > 0) enqueueFiles(dropped)
  }

  async function submit() {
    const prompt = text.trim()
    if ((!prompt && attachments.length === 0) || !deviceId || submitting || load.status !== 'ready') {
      return
    }
    const targetDevice = devices.find((device) => device.id === deviceId) ?? null
    if (!targetDevice) return

    setSubmitting(true)
    setSubmitError('')
    try {
      const harness: HarnessId = targetDevice.capabilities.harnesses.includes('opencode')
        ? 'opencode'
        : targetDevice.capabilities.harnesses[0] ?? 'opencode'

      let pending = pendingConversationRef.current
      if (!pending) {
        // Send the default this window shows, so the chat cannot start with another.
        const sentModel = model || (harness === 'opencode' && providers?.chatDefault?.model)
        const [orgMcps, connectedApps] = await Promise.all([
          listMcpServers().catch(() => []),
          loadConnectedApps().catch(() => []),
        ])
        const enabledMcpServers = defaultEnabledMcpNames(orgMcps, {
          remoteDevice: targetDevice.kind === 'open-terminal',
          opencode: harness === 'opencode',
        })
        const enabledConnectors = connectedApps.map((app) => app.key)
        const conversation = await createConversation({
          deviceId,
          harness,
          ...(sentModel ? { model: sentModel } : {}),
          ...(enabledMcpServers.length > 0 ? { enabledMcpServers } : {}),
          ...(enabledConnectors.length > 0 ? { enabledConnectors } : {}),
        })
        pending = { id: conversation.id, uploadedMap: new Map() }
        pendingConversationRef.current = pending
      }

      const attachmentIds: string[] = []
      for (const item of attachments) {
        const existingId = pending.uploadedMap.get(item.id)
        if (existingId) {
          attachmentIds.push(existingId)
          continue
        }
        const uploaded = await uploadAttachment(pending.id, item.file)
        pending.uploadedMap.set(item.id, uploaded.id)
        attachmentIds.push(uploaded.id)
      }

      await sendPrompt(pending.id, prompt, attachmentIds.length > 0 ? attachmentIds : undefined)
      const finishedConversationId = pending.id
      pendingConversationRef.current = null
      storeDeviceId(deviceId)
      storeModelForDevice(deviceId, model)
      // Hand off to the shell: it hides this window and opens the
      // conversation in the main window.
      window.location.assign(conversationDeepLink(finishedConversationId))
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
  const canSubmit =
    ready &&
    Boolean(selectedDevice) &&
    (text.trim().length > 0 || attachments.length > 0) &&
    !submitting

  return (
    <div
      className={dragOver ? 'quick-entry qe-dropzone drag-over' : 'quick-entry qe-dropzone'}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className="qe-head">
        <span className="qe-title">Quick Entry</span>
        <div className="qe-controls">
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
                        pendingConversationRef.current = null
                        setDeviceId(device.id)
                        storeDeviceId(device.id)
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

          <select
            className="qe-model-select"
            aria-label="Model"
            title={
              chosenModel
                ? modelFactsLine(chosenModel) || `Model: ${chosenModel.name}`
                : 'Choose model'
            }
            value={model}
            disabled={!ready || !selectedDevice || modelsLoading || submitting}
            onChange={(event) => {
              const nextModel = event.target.value
              pendingConversationRef.current = null
              setModel(nextModel)
              if (deviceId) storeModelForDevice(deviceId, nextModel)
            }}
          >
            <option value="">
              {modelsLoading
                ? 'Loading models…'
                : `Default${defaultModel ? ` (${shortModelLabel(defaultModel)})` : ''}`}
            </option>
            {(providers?.providers ?? []).map((provider) => (
              <optgroup key={provider.id} label={provider.name}>
                {provider.models.map((candidate) => (
                  <option key={candidate.id} value={candidate.id}>
                    {candidate.name}
                    {modelOptionSuffix(candidate)}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </div>
      </div>

      <div className="qe-context-bar" aria-label="Quick context actions">
        <button
          type="button"
          className="qe-context-pill"
          disabled={!ready || submitting || contextBusy}
          onClick={() => void handleCaptureScreen()}
        >
          Capture screen
        </button>
        <button
          type="button"
          className="qe-context-pill"
          disabled={!ready || submitting || contextBusy}
          onClick={() => void handlePasteClipboard()}
        >
          Paste clipboard
        </button>
        <button
          type="button"
          className="qe-context-pill"
          disabled={!ready || submitting || contextBusy}
          onClick={() => fileInputRef.current?.click()}
        >
          Attach file…
        </button>
        <input
          ref={fileInputRef}
          type="file"
          className="attach-input"
          accept={ATTACHMENT_ACCEPT}
          multiple
          aria-label="Attach files to quick entry"
          onChange={(event) => {
            enqueueFiles(Array.from(event.target.files ?? []))
            event.target.value = ''
          }}
        />
      </div>

      {attachments.length > 0 ? (
        <div className="qe-attachments" aria-label="Attached files">
          {attachments.map((item) => (
            <span key={item.id} className="qe-attachment-chip">
              {item.previewUrl ? (
                <img
                  src={item.previewUrl}
                  alt={item.file.name}
                  className="qe-attachment-thumb"
                />
              ) : null}
              <span className="qe-attachment-name">
                {item.file.name} · {formatQuickFileSize(item.file.size)}
              </span>
              <button
                type="button"
                className="qe-attachment-remove"
                aria-label={`Remove ${item.file.name}`}
                disabled={submitting}
                onClick={() => removeAttachment(item.id)}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      ) : null}

      <textarea
        ref={textareaRef}
        className="qe-input"
        rows={3}
        autoFocus
        placeholder="Ask MoreHelm anything… (paste screenshots or drop files)"
        value={text}
        disabled={!ready}
        onChange={(event) => setText(event.target.value)}
        onPaste={handleTextareaPaste}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            void submit()
          }
        }}
      />

      {contextNotice ? <p className="qe-notice">{contextNotice}</p> : null}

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
              Open MoreHelm to sign in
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
                Open MoreHelm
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
              Open MoreHelm to add a device
            </Button>
          }
        >
          No devices are registered on this hub yet, so there is nowhere to run a prompt.
        </Banner>
      ) : null}

      <div className="qe-foot">
        <span className="qe-hint">
          Enter to send · Shift+Enter new line · Paste or drop files · Esc to dismiss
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
