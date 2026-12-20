import { useEffect, useRef, useState } from 'react'
import type { TranscribeStatus } from '@overseeker/shared'
import { errorMessage, getTranscribeStatus, transcribeAudio } from '../api.js'

interface SpeechRecognitionResultLike {
  readonly isFinal: boolean
  readonly 0?: { readonly transcript?: string }
}

interface SpeechRecognitionEventLike {
  readonly resultIndex: number
  readonly results: ArrayLike<SpeechRecognitionResultLike>
}

interface SpeechRecognitionErrorEventLike {
  readonly error?: string
}

interface SpeechRecognitionInstance {
  continuous: boolean
  interimResults: boolean
  lang: string
  onresult: ((event: SpeechRecognitionEventLike) => void) | null
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  abort(): void
}

type SpeechRecognitionCtor = new () => SpeechRecognitionInstance

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor
    webkitSpeechRecognition?: SpeechRecognitionCtor
  }
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null
}

function isDesktopShell(): boolean {
  if (typeof window === 'undefined') return false
  const w = window as unknown as { __TAURI_INTERNALS__?: unknown; __TAURI__?: unknown }
  return Boolean(w.__TAURI_INTERNALS__ || w.__TAURI__) || navigator.userAgent.includes('Tauri')
}

function canRecordLocally(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof MediaRecorder !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices?.getUserMedia)
  )
}

function pickAudioMimeType(): string {
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4']
  for (const type of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(type)) {
      return type
    }
  }
  return 'audio/webm'
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

interface DictationButtonProps {
  disabled?: boolean
  /** Render as a compact icon button inside the chat composer bar. */
  compact?: boolean
  /** Append finalized dictated text into the composer. */
  onTranscript: (text: string) => void
  /** Optional error callback rendered near the composer. */
  onError?: (message: string) => void
}

/**
 * Voice dictation toggle for the chat composer.
 *
 * Prefers local hub transcription (`POST /api/transcribe` via MediaRecorder)
 * whenever configured — especially in the desktop shell so audio never leaves
 * the user's machines — and falls back to the browser Web Speech API in
 * browser/PWA sessions.
 */
export function DictationButton({
  disabled,
  compact = false,
  onTranscript,
  onError,
}: DictationButtonProps) {
  const [localStatus, setLocalStatus] = useState<TranscribeStatus | null>(null)
  const [listening, setListening] = useState(false)
  const [transcribing, setTranscribing] = useState(false)
  const [interim, setInterim] = useState('')
  const [localFailed, setLocalFailed] = useState(false)
  const [useBrowserFallback, setUseBrowserFallback] = useState(false)
  const mountedRef = useRef(true)
  const activeModeRef = useRef<'local' | 'webspeech' | null>(null)
  const recognitionRef = useRef<SpeechRecognitionInstance | null>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const chunksRef = useRef<Blob[]>([])

  useEffect(() => {
    mountedRef.current = true
    let active = true
    void getTranscribeStatus()
      .then((status) => {
        if (active) setLocalStatus(status)
      })
      .catch(() => {
        if (active) setLocalStatus({ localAvailable: false, backend: null })
      })
    return () => {
      active = false
      mountedRef.current = false
      recognitionRef.current?.abort()
      const recorder = recorderRef.current
      if (recorder) {
        recorder.onstop = null
        if (recorder.state !== 'inactive') {
          try {
            recorder.stop()
          } catch {
            /* ignore stop errors during unmount */
          }
        }
      }
      streamRef.current?.getTracks().forEach((t) => t.stop())
    }
  }, [])

  const SpeechCtor = getSpeechRecognitionCtor()
  const desktop = isDesktopShell()
  const localConfigured = Boolean(localStatus?.localAvailable && canRecordLocally())
  const canUseWebSpeech = Boolean(SpeechCtor)
  const useLocal = localConfigured && !useBrowserFallback
  const supported = useLocal || canUseWebSpeech

  function stopLocalRecording() {
    const recorder = recorderRef.current
    if (recorder && recorder.state !== 'inactive') {
      recorder.stop()
    }
    activeModeRef.current = null
    setListening(false)
  }

  async function startLocalRecording() {
    onError?.('')
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (!mountedRef.current) {
        stream.getTracks().forEach((t) => t.stop())
        return
      }
      streamRef.current = stream
      const mimeType = pickAudioMimeType()
      const recorder = new MediaRecorder(stream, { mimeType })
      chunksRef.current = []
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data)
      }
      recorder.onstop = () => {
        stream.getTracks().forEach((t) => t.stop())
        streamRef.current = null
        recorderRef.current = null
        const blob = new Blob(chunksRef.current, { type: mimeType })
        chunksRef.current = []
        if (!mountedRef.current) return
        if (blob.size === 0) {
          onError?.('No audio captured — check your microphone and try again.')
          return
        }
        setTranscribing(true)
        void blobToBase64(blob)
          .then((audioBase64) =>
            transcribeAudio({
              audioBase64,
              mimeType,
              language: navigator.language || undefined,
            }),
          )
          .then((res) => {
            if (!mountedRef.current) return
            const text = res.text.trim()
            if (text) {
              setLocalFailed(false)
              onTranscript(text)
            } else {
              // Empty text is a failure the user should be able to
              // route around, not a dead end: a backend that returns
              // "" forever (wrong model, silent input device) would
              // otherwise never offer browser dictation (#65).
              setLocalFailed(true)
              onError?.(
                canUseWebSpeech && !desktop
                  ? 'No speech recognized locally — try again, or use browser dictation.'
                  : 'No speech recognized — check your microphone and try again.',
              )
            }
          })
          .catch((err: unknown) => {
            if (!mountedRef.current) return
            setLocalFailed(true)
            const msg = errorMessage(err)
            onError?.(
              canUseWebSpeech && !desktop
                ? `Local dictation failed: ${msg}. Retry locally or use browser dictation.`
                : `Dictation failed: ${msg}`,
            )
          })
          .finally(() => {
            if (mountedRef.current) setTranscribing(false)
          })
      }
      recorderRef.current = recorder
      activeModeRef.current = 'local'
      recorder.start()
      setListening(true)
    } catch (err: unknown) {
      if (!mountedRef.current) return
      setLocalFailed(true)
      activeModeRef.current = null
      onError?.(`Microphone access failed: ${errorMessage(err)}`)
      setListening(false)
    }
  }

  function startWebSpeech() {
    if (!SpeechCtor) return
    onError?.('')
    try {
      const recognition = new SpeechCtor()
      recognition.continuous = true
      recognition.interimResults = true
      recognition.lang = navigator.language || 'en-US'
      recognition.onresult = (event) => {
        if (!mountedRef.current) return
        let finalText = ''
        let interimText = ''
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const result = event.results[i]
          const transcript = result?.[0]?.transcript ?? ''
          if (result?.isFinal) finalText += transcript
          else interimText += transcript
        }
        setInterim(interimText.trim())
        if (finalText.trim()) onTranscript(finalText.trim())
      }
      recognition.onerror = (event) => {
        if (!mountedRef.current) return
        const code = event.error ?? 'unknown'
        if (code === 'no-speech') {
          onError?.('No speech recognized — try again.')
        } else if (code !== 'aborted') {
          onError?.(`Dictation error: ${code}`)
        }
        activeModeRef.current = null
        setListening(false)
        setInterim('')
      }
      recognition.onend = () => {
        recognitionRef.current = null
        activeModeRef.current = null
        if (!mountedRef.current) return
        setListening(false)
        setInterim('')
      }
      recognitionRef.current = recognition
      activeModeRef.current = 'webspeech'
      recognition.start()
      setListening(true)
    } catch (err: unknown) {
      activeModeRef.current = null
      onError?.(`Dictation failed: ${errorMessage(err)}`)
      setListening(false)
    }
  }

  function stopWebSpeech() {
    recognitionRef.current?.stop()
    activeModeRef.current = null
    setListening(false)
    setInterim('')
  }

  function handleClick() {
    if (transcribing) return
    if (listening) {
      if (activeModeRef.current === 'local') stopLocalRecording()
      else stopWebSpeech()
      return
    }
    if (useLocal) {
      void startLocalRecording()
    } else if (canUseWebSpeech) {
      startWebSpeech()
    }
  }

  function handleEnableBrowserFallback() {
    if (transcribing || listening || !canUseWebSpeech) return
    setUseBrowserFallback(true)
    setLocalFailed(false)
    onError?.('')
    startWebSpeech()
  }

  const showBrowserFallbackAction =
    localFailed && !useBrowserFallback && canUseWebSpeech && !desktop && !listening && !transcribing
  const showReturnToLocalAction =
    useBrowserFallback && localConfigured && !listening && !transcribing

  const title = !supported
    ? desktop
      ? 'Dictation unavailable: configure LOCAL_TRANSCRIBE_URL or LOCAL_TRANSCRIBE_CMD on the hub for local transcription'
      : 'Dictation unavailable in this browser (configure LOCAL_TRANSCRIBE_URL on the hub or use a browser with Web Speech API)'
    : useLocal
      ? listening
        ? 'Stop recording and transcribe locally'
        : `Dictate (${localStatus?.label ?? 'local transcription'})`
      : listening
        ? 'Stop dictation'
        : 'Dictate with browser speech recognition'

  return (
    <>
      <button
        type="button"
        className={
          compact
            ? listening
              ? 'composer-icon-btn danger'
              : 'composer-icon-btn ghost'
            : listening
              ? 'danger'
              : 'ghost'
        }
        disabled={disabled || transcribing || !supported}
        aria-pressed={listening}
        aria-label={transcribing ? 'Transcribing audio' : listening ? 'Stop dictation' : 'Dictate'}
        title={title}
        onClick={handleClick}
      >
        {compact ? (
          <svg
            viewBox="0 0 24 24"
            width="16"
            height="16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            {listening ? (
              <rect x="6" y="6" width="12" height="12" fill="currentColor" stroke="none" />
            ) : (
              <>
                <rect x="9" y="3" width="6" height="11" rx="3" />
                <path d="M5 11a7 7 0 0 0 14 0" />
                <path d="M12 18v3" />
                <path d="M8 21h8" />
              </>
            )}
          </svg>
        ) : transcribing ? (
          'Transcribing…'
        ) : listening ? (
          'Stop mic'
        ) : (
          'Dictate'
        )}
      </button>
      {showBrowserFallbackAction ? (
        <button
          type="button"
          className="ghost small"
          disabled={disabled}
          title="Switch to browser Web Speech API (may send audio to your browser vendor's speech service)"
          onClick={handleEnableBrowserFallback}
        >
          Use browser dictation
        </button>
      ) : null}
      {showReturnToLocalAction ? (
        <button
          type="button"
          className="ghost small"
          disabled={disabled}
          title="Switch back to hub local transcription"
          onClick={() => {
            setUseBrowserFallback(false)
            setLocalFailed(false)
            onError?.('')
          }}
        >
          Use local dictation
        </button>
      ) : null}
      {interim ? (
        <span className="muted small" aria-live="polite">
          “{interim}”
        </span>
      ) : null}
    </>
  )
}
