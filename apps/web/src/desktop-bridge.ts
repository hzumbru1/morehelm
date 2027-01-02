/**
 * Browser-safe bridge between the MoreHelm web SPA and the MoreHelm
 * Tauri desktop shell.
 *
 * Every function degrades cleanly to a safe no-op when running in a standard
 * browser (outside Tauri). Inside the desktop shell, IPC commands are granted
 * fail-closed to the configured hub origin on the `main` window only.
 */

export interface DesktopShortcuts {
  quickEntry: string
  screenshot: string
  defaultQuickEntry: string
  defaultScreenshot: string
}

export interface SetDesktopShortcutsInput {
  quickEntry?: string
  screenshot?: string
}

export type DesktopUpdateStatus =
  | { status: 'up_to_date'; version: string }
  | { status: 'available'; version: string; notes?: string | null }
  | { status: 'not_configured' }

export interface DesktopFolderDropDetail {
  path: string
}

export interface DesktopMcpbOpenDetail {
  filename: string
  base64: string
  sizeBytes: number
}

export interface DesktopDeepLinkDetail {
  url: string
}

export interface DesktopUpdateAvailableDetail {
  version: string
  notes: string | null
}

export type OfflineSpeechEngine = 'whisper-cli' | 'windows-speech' | 'none' | (string & {})

export interface OfflineSpeechStatus {
  available: boolean
  engine: OfflineSpeechEngine
  modelInstalled: boolean
  modelName: string | null
  downloading: boolean
  detail: string | null
}

export interface OfflineTranscriptionResult {
  text: string
  engine: string
  durationMs: number
}

/**
 * Normalize Rust (`snake_case`) or JS (`camelCase`) offline speech payloads
 * into one strict frontend shape.
 */
export function normalizeOfflineSpeechStatus(raw: unknown): OfflineSpeechStatus {
  if (!raw || typeof raw !== 'object') {
    return {
      available: false,
      engine: 'none',
      modelInstalled: false,
      modelName: null,
      downloading: false,
      detail: null,
    }
  }
  const obj = raw as Record<string, unknown>
  const available = Boolean(obj.available)
  const engine = typeof obj.engine === 'string' && obj.engine.trim() ? obj.engine : 'none'
  const modelInstalled = Boolean(obj.model_installed ?? obj.modelInstalled)
  const rawName = obj.model_name ?? obj.modelName
  const modelName = typeof rawName === 'string' && rawName.trim() ? rawName : null
  const downloading = Boolean(obj.downloading)
  const detail = typeof obj.detail === 'string' && obj.detail.trim() ? obj.detail : null
  return { available, engine, modelInstalled, modelName, downloading, detail }
}

export type PendingDesktopEvent =
  | { type: 'desktop-folder-drop'; path: string }
  | { type: 'mcpb-open'; filename: string; base64: string; sizeBytes: number }
  | { type: 'deep-link'; url: string }
  | { type: 'update-available'; version: string; notes?: string | null }

export const DEFAULT_DESKTOP_SHORTCUTS: Readonly<DesktopShortcuts> = {
  quickEntry: 'CmdOrCtrl+Shift+O',
  screenshot: 'CmdOrCtrl+Shift+S',
  defaultQuickEntry: 'CmdOrCtrl+Shift+O',
  defaultScreenshot: 'CmdOrCtrl+Shift+S',
}

interface TauriInvokeWindow {
  __TAURI_INTERNALS__?: {
    invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>
  }
  __TAURI__?: {
    core?: {
      invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>
    }
  }
}

function getTauriInvoke():
  | (<T>(cmd: string, args?: Record<string, unknown>) => Promise<T>)
  | null {
  if (typeof window === 'undefined') return null
  // The Android app is a Tauri shell too, but has none of the desktop commands.
  if (typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent)) return null
  const w = window as unknown as TauriInvokeWindow
  return w.__TAURI__?.core?.invoke ?? w.__TAURI_INTERNALS__?.invoke ?? null
}

/** True when the SPA is running inside the MoreHelm Tauri desktop shell. */
export function isMoreHelmDesktop(): boolean {
  return getTauriInvoke() !== null
}

async function invokeDesktop<T>(
  cmd: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const invoke = getTauriInvoke()
  if (!invoke) {
    throw new Error('MoreHelm desktop bridge is unavailable in this environment.')
  }
  return invoke<T>(cmd, args)
}

/** Return whether Launch at Login is enabled (false outside desktop). */
export async function getAutostartEnabled(): Promise<boolean> {
  if (!isMoreHelmDesktop()) return false
  return invokeDesktop<boolean>('get_autostart_enabled')
}

/** Enable or disable Launch at Login (no-op returning false outside desktop). */
export async function setAutostartEnabled(enabled: boolean): Promise<boolean> {
  if (!isMoreHelmDesktop()) return false
  return invokeDesktop<boolean>('set_autostart_enabled', { enabled: Boolean(enabled) })
}

/** Fetch the active and default desktop global shortcuts (defaults outside desktop). */
export async function getDesktopShortcuts(): Promise<DesktopShortcuts> {
  if (!isMoreHelmDesktop()) {
    return { ...DEFAULT_DESKTOP_SHORTCUTS }
  }
  return invokeDesktop<DesktopShortcuts>('get_desktop_shortcuts')
}

/** Update one or both customizable desktop global shortcuts (no-op outside desktop). */
export async function setDesktopShortcuts(
  input: SetDesktopShortcutsInput,
): Promise<DesktopShortcuts> {
  if (!isMoreHelmDesktop()) {
    return {
      ...DEFAULT_DESKTOP_SHORTCUTS,
      ...(input.quickEntry ? { quickEntry: input.quickEntry } : {}),
      ...(input.screenshot ? { screenshot: input.screenshot } : {}),
    }
  }
  return invokeDesktop<DesktopShortcuts>('set_desktop_shortcuts', {
    quickEntry: input.quickEntry ?? null,
    screenshot: input.screenshot ?? null,
  })
}

/** Reset desktop global shortcuts back to defaults (no-op outside desktop). */
export async function resetDesktopShortcuts(): Promise<DesktopShortcuts> {
  if (!isMoreHelmDesktop()) {
    return { ...DEFAULT_DESKTOP_SHORTCUTS }
  }
  return invokeDesktop<DesktopShortcuts>('reset_desktop_shortcuts')
}

/** Check for signed desktop shell updates (returns `not_configured` outside desktop). */
export async function checkForDesktopUpdates(): Promise<DesktopUpdateStatus> {
  if (!isMoreHelmDesktop()) {
    return { status: 'not_configured' }
  }
  return invokeDesktop<DesktopUpdateStatus>('check_for_updates')
}

/** Download, verify, install, and restart into a pending signed update (no-op outside desktop). */
export async function installDesktopUpdate(): Promise<void> {
  if (!isMoreHelmDesktop()) return
  await invokeDesktop<void>('install_desktop_update')
}

/** Open the desktop shell's hub setup screen so the user can switch to a different hub URL. */
export async function openDesktopHubSetup(): Promise<void> {
  if (!isMoreHelmDesktop()) return
  await invokeDesktop<void>('open_hub_setup')
}

/**
 * Open a conversation in a dedicated focused desktop pop-out window
 * (`popout-<conversationId>`), reusing the window if already open.
 * Returns false outside the Tauri desktop shell so callers fall back to `window.open`.
 */
export async function openPopoutWindow(conversationId: string): Promise<boolean> {
  if (!isMoreHelmDesktop()) return false
  await invokeDesktop<void>('open_popout_window', { conversationId })
  return true
}

/** Query the desktop shell's strictly offline speech backend status. */
export async function getOfflineSpeechStatus(): Promise<OfflineSpeechStatus> {
  if (!isMoreHelmDesktop()) return normalizeOfflineSpeechStatus(null)
  try {
    const raw = await invokeDesktop<unknown>('get_offline_speech_status')
    return normalizeOfflineSpeechStatus(raw)
  } catch {
    return normalizeOfflineSpeechStatus(null)
  }
}

/** Download/verify the offline desktop speech model (atomic SHA-256 verified). */
export async function prepareOfflineSpeechModel(): Promise<OfflineSpeechStatus> {
  if (!isMoreHelmDesktop()) return normalizeOfflineSpeechStatus(null)
  const raw = await invokeDesktop<unknown>('prepare_offline_speech_model')
  return normalizeOfflineSpeechStatus(raw)
}

/**
 * Transcribe a 16 kHz mono 16-bit PCM WAV clip locally on-device via Tauri.
 * Strictly offline — never contacts any cloud speech provider.
 */
export async function transcribeOfflineAudio(input: {
  wavBase64: string
  language?: string | null
}): Promise<OfflineTranscriptionResult> {
  const raw = await invokeDesktop<Record<string, unknown>>('transcribe_offline_audio', {
    wavBase64: input.wavBase64,
    language: input.language ?? null,
  })
  return {
    text: typeof raw?.text === 'string' ? raw.text : '',
    engine: typeof raw?.engine === 'string' ? raw.engine : 'none',
    durationMs:
      typeof raw?.duration_ms === 'number'
        ? raw.duration_ms
        : typeof raw?.durationMs === 'number'
          ? raw.durationMs
          : 0,
  }
}

/** Report active run count so the desktop shell guards against accidental mid-run quits. */
export async function setActiveRunsCount(count: number): Promise<void> {
  if (!isMoreHelmDesktop()) return
  try {
    await invokeDesktop<void>('set_active_runs_count', { count: Math.max(0, Math.floor(count)) })
  } catch {
    /* older desktop shells ignore gracefully */
  }
}

/** List installed Windows WSL2 distributions (empty outside Windows desktop). */
export async function listWslDistros(): Promise<string[]> {
  if (!isMoreHelmDesktop()) return []
  try {
    const list = await invokeDesktop<unknown>('list_wsl_distros')
    return Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

function dispatchBufferedEvent(event: PendingDesktopEvent): void {
  if (typeof window === 'undefined' || !event || typeof event !== 'object') return
  switch (event.type) {
    case 'desktop-folder-drop':
      if (typeof event.path === 'string' && event.path.length > 0) {
        window.dispatchEvent(
          new CustomEvent<DesktopFolderDropDetail>('morehelm:desktop-folder-drop', {
            detail: { path: event.path },
          }),
        )
      }
      break
    case 'mcpb-open':
      if (
        typeof event.filename === 'string' &&
        typeof event.base64 === 'string' &&
        typeof event.sizeBytes === 'number'
      ) {
        window.dispatchEvent(
          new CustomEvent<DesktopMcpbOpenDetail>('morehelm:mcpb-open', {
            detail: {
              filename: event.filename,
              base64: event.base64,
              sizeBytes: event.sizeBytes,
            },
          }),
        )
      }
      break
    case 'deep-link':
      if (typeof event.url === 'string' && event.url.startsWith('morehelm://')) {
        window.dispatchEvent(
          new CustomEvent<DesktopDeepLinkDetail>('morehelm:deep-link', {
            detail: { url: event.url },
          }),
        )
      }
      break
    case 'update-available':
      if (typeof event.version === 'string' && event.version.length > 0) {
        window.dispatchEvent(
          new CustomEvent<DesktopUpdateAvailableDetail>('morehelm:update-available', {
            detail: {
              version: event.version,
              notes: typeof event.notes === 'string' ? event.notes : null,
            },
          }),
        )
      }
      break
  }
}

/**
 * Flush any cold-start desktop events buffered before the web UI mounted
 * (`.mcpb` open, `morehelm://` deep link, folder drop, update notification)
 * and mark the bridge ready for live DOM `CustomEvent` delivery.
 *
 * By default (`dispatch !== false`), each flushed event is also dispatched as
 * its matching `CustomEvent` on `window` so listeners registered with
 * `onDesktop*` handle both cold-start and live events identically. Pass
 * `{ dispatch: false }` to inspect the returned array without dispatching.
 */
export async function takePendingDesktopEvents(options?: {
  dispatch?: boolean
}): Promise<PendingDesktopEvent[]> {
  if (!isMoreHelmDesktop()) return []
  const events = await invokeDesktop<PendingDesktopEvent[]>('take_pending_desktop_events')
  if (!Array.isArray(events)) return []
  if (options?.dispatch !== false) {
    for (const event of events) {
      dispatchBufferedEvent(event)
    }
  }
  return events
}

/** Subscribe to native OS folder drag-and-drop events (`morehelm:desktop-folder-drop`). */
export function onDesktopFolderDrop(
  cb: (detail: DesktopFolderDropDetail) => void,
): () => void {
  if (typeof window === 'undefined') return () => {}
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<{ path?: unknown }>).detail
    if (detail && typeof detail.path === 'string' && detail.path.length > 0) {
      cb({ path: detail.path })
    }
  }
  window.addEventListener('morehelm:desktop-folder-drop', listener)
  return () => window.removeEventListener('morehelm:desktop-folder-drop', listener)
}

/** Subscribe to OS `.mcpb` bundle open events (`morehelm:mcpb-open`). */
export function onDesktopMcpbOpen(
  cb: (detail: DesktopMcpbOpenDetail) => void,
): () => void {
  if (typeof window === 'undefined') return () => {}
  const listener = (event: Event) => {
    const detail = (
      event as CustomEvent<{
        filename?: unknown
        base64?: unknown
        sizeBytes?: unknown
      }>
    ).detail
    if (
      detail &&
      typeof detail.filename === 'string' &&
      detail.filename.length > 0 &&
      typeof detail.base64 === 'string' &&
      typeof detail.sizeBytes === 'number' &&
      Number.isFinite(detail.sizeBytes) &&
      detail.sizeBytes > 0
    ) {
      cb({
        filename: detail.filename,
        base64: detail.base64,
        sizeBytes: detail.sizeBytes,
      })
    }
  }
  window.addEventListener('morehelm:mcpb-open', listener)
  return () => window.removeEventListener('morehelm:mcpb-open', listener)
}

/** Subscribe to allowlisted `morehelm://` deep-link events (`morehelm:deep-link`). */
export function onDesktopDeepLink(
  cb: (detail: DesktopDeepLinkDetail) => void,
): () => void {
  if (typeof window === 'undefined') return () => {}
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<{ url?: unknown }>).detail
    if (
      detail &&
      typeof detail.url === 'string' &&
      detail.url.startsWith('morehelm://')
    ) {
      cb({ url: detail.url })
    }
  }
  window.addEventListener('morehelm:deep-link', listener)
  return () => window.removeEventListener('morehelm:deep-link', listener)
}

/** Subscribe to silent background signed update notifications (`morehelm:update-available`). */
export function onDesktopUpdateAvailable(
  cb: (detail: DesktopUpdateAvailableDetail) => void,
): () => void {
  if (typeof window === 'undefined') return () => {}
  const listener = (event: Event) => {
    const detail = (
      event as CustomEvent<{ version?: unknown; notes?: unknown }>
    ).detail
    if (detail && typeof detail.version === 'string' && detail.version.length > 0) {
      cb({
        version: detail.version,
        notes: typeof detail.notes === 'string' ? detail.notes : null,
      })
    }
  }
  window.addEventListener('morehelm:update-available', listener)
  return () => window.removeEventListener('morehelm:update-available', listener)
}

/** Open the system browser to sign this app in; resolves to the request's challenge. */
export const startBrowserSignin = (): Promise<string> => invokeDesktop<string>('start_browser_signin')
