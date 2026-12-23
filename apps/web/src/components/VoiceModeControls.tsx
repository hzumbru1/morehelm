import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { TranscribeStatus } from '@overseeker/shared'
import { errorMessage, getTranscribeStatus, transcribeAudio } from '../api.js'
import { Button, Switch, Tag, Tooltip } from '../ui/index.js'

export type VoicePhase = 'idle' | 'listening' | 'thinking' | 'speaking'

export interface VoiceModeToggleButtonProps {
  enabled: boolean
  available: boolean
  disabled?: boolean
  phase?: VoicePhase
  unavailableHint?: string
  onToggle: () => void
}

export interface VoiceModeControlsProps {
  /** Controlled active state (optional — works uncontrolled when omitted). */
  enabled?: boolean
  onEnabledChange?: (enabled: boolean) => void
  /**
   * Hide the inline Voice Mode toggle button (useful when placing
   * `VoiceModeToggleButton` in the composer bar and rendering the status bar
   * as a full-width strip above or below the composer).
   */
  hideToggle?: boolean
  /** Disable voice mode controls (e.g. archived conversation). */
  disabled?: boolean
  /** Active conversation ID — changing conversations stops in-flight speech cleanly. */
  conversationId?: string
  /** True while the assistant is currently generating a reply ("Thinking" state). */
  isResponding?: boolean
  /** Latest completed assistant reply; spoken aloud once when a new message completes. */
  latestAssistantMessage?: { id: string; content: string } | null
  /** True when hub server TTS (`/api/voice/speak`) is configured and available. */
  serverTtsAvailable?: boolean
  /** Optional default voice identifier forwarded to `onSpeakText`. */
  defaultVoice?: string
  /**
   * Server TTS synthesis callback (wired to `/api/voice/speak`).
   * Automatically falls back to browser `window.speechSynthesis` when unavailable
   * or if server synthesis fails.
   */
  onSpeakText?: (
    text: string,
    options?: { voice?: string; signal?: AbortSignal },
  ) => Promise<Blob>
  /**
   * Delivers finalized spoken text captured during Voice Mode.
   * `autoSend` is true when hands-free auto-listen is enabled.
   */
  onTranscript?: (text: string, options: { autoSend: boolean }) => void
  /** Optional external hook to trigger dictation if the host manages mic capture. */
  onRequestListen?: () => void
  /** Optional external listening state when driving mic capture via `onRequestListen`. */
  externalListening?: boolean
  /** Initial state of the "Auto-listen after reply" toggle (defaults to false). */
  defaultAutoListen?: boolean
  /** Optional callback for surfacing voice/microphone errors near the composer. */
  onError?: (message: string) => void
}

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

const MAX_SPEECH_CHARS = 3_800
const MAX_LOCAL_RECORD_MS = 120_000
const AUTO_LISTEN_DELAY_MS = 220

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor
    webkitSpeechRecognition?: SpeechRecognitionCtor
  }
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null
}

function hasBrowserSpeechSynthesis(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.speechSynthesis !== 'undefined' &&
    typeof SpeechSynthesisUtterance !== 'undefined'
  )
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

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  )
}

/**
 * Strip markdown formatting and lengthy fenced code blocks so spoken assistant
 * replies sound natural and stay within server TTS length caps.
 */
export function prepareTextForSpeech(markdown: string): string {
  const cleaned = markdown
    .replace(/```[\s\S]*?```/g, ' Code block omitted. ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/[*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()

  if (cleaned.length <= MAX_SPEECH_CHARS) return cleaned
  return `${cleaned.slice(0, MAX_SPEECH_CHARS - 1).trimEnd()}…`
}

/**
 * Split long speech text into sentence-sized chunks so browser
 * `window.speechSynthesis` does not silently stall on long utterances.
 */
export function splitSpeechChunks(text: string, maxChunkChars = 220): string[] {
  const trimmed = text.trim()
  if (!trimmed) return []
  const sentences = trimmed.split(/(?<=[.!?])\s+/)
  const chunks: string[] = []
  let current = ''

  for (const sentence of sentences) {
    if (sentence.length > maxChunkChars) {
      if (current) {
        chunks.push(current)
        current = ''
      }
      const words = sentence.split(/\s+/)
      let part = ''
      for (const word of words) {
        const candidate = part ? `${part} ${word}` : word
        if (candidate.length > maxChunkChars && part) {
          chunks.push(part)
          part = word
        } else {
          part = candidate
        }
      }
      if (part) chunks.push(part)
      continue
    }

    const candidate = current ? `${current} ${sentence}` : sentence
    if (candidate.length > maxChunkChars && current) {
      chunks.push(current)
      current = sentence
    } else {
      current = candidate
    }
  }
  if (current) chunks.push(current)
  return chunks
}

/**
 * Standalone toggle button for Voice Mode (fits directly inside `.composer-bar-right`).
 */
export function VoiceModeToggleButton({
  enabled,
  available,
  disabled = false,
  phase = 'idle',
  unavailableHint = 'Voice mode unavailable: browser speech synthesis is unsupported and hub TTS is not configured',
  onToggle,
}: VoiceModeToggleButtonProps) {
  const tooltipText = !available
    ? unavailableHint
    : enabled
      ? `Voice mode active (${phase}) — click to turn off`
      : 'Turn on hands-free Voice Mode (speaks completed replies aloud)'

  return (
    <Tooltip content={tooltipText} side="top">
      <button
        type="button"
        className={enabled ? 'composer-chip-btn active' : 'composer-chip-btn'}
        disabled={disabled || !available}
        aria-pressed={enabled}
        aria-label={enabled ? 'Turn off Voice Mode' : 'Turn on Voice Mode'}
        title={tooltipText}
        onClick={onToggle}
      >
        <svg
          viewBox="0 0 24 24"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M11 5L6 9H2v6h4l5 4V5z" />
          {enabled ? (
            <>
              <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
              <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
            </>
          ) : (
            <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
          )}
        </svg>
        <span className="composer-chip-label">Voice</span>
      </button>
    </Tooltip>
  )
}

/**
 * Optional Hands-Free Voice Mode controls built alongside `DictationButton`.
 *
 * - Speaks newly completed assistant replies aloud via server TTS (`/api/voice/speak`)
 *   when configured, with automatic zero-config fallback to browser `window.speechSynthesis`.
 * - Provides Mute / Stop speaking controls, optional Auto-listen after reply,
 *   clear Listening / Thinking / Speaking indicators, and immediate Esc/click interrupt.
 * - Cleans up `window.speechSynthesis`, `Audio` instances, `blob:` URLs, `AbortController`s,
 *   and microphone streams on stop, conversation switch, disable, or unmount.
 */
export function VoiceModeControls({
  enabled: controlledEnabled,
  onEnabledChange,
  hideToggle = false,
  disabled = false,
  conversationId,
  isResponding = false,
  latestAssistantMessage = null,
  serverTtsAvailable = false,
  defaultVoice,
  onSpeakText,
  onTranscript,
  onRequestListen,
  externalListening = false,
  defaultAutoListen = false,
  onError,
}: VoiceModeControlsProps) {
  const [uncontrolledEnabled, setUncontrolledEnabled] = useState(false)
  const enabled = controlledEnabled !== undefined ? controlledEnabled : uncontrolledEnabled

  const setEnabled = useCallback(
    (next: boolean) => {
      if (controlledEnabled === undefined) setUncontrolledEnabled(next)
      onEnabledChange?.(next)
    },
    [controlledEnabled, onEnabledChange],
  )

  const [muted, setMuted] = useState(false)
  const [autoListen, setAutoListen] = useState(defaultAutoListen)
  const [speaking, setSpeaking] = useState(false)
  const [listening, setListening] = useState(false)
  const [transcribing, setTranscribing] = useState(false)
  const [interimText, setInterimText] = useState('')
  const [statusMessage, setStatusMessage] = useState('')
  const [localTranscribeStatus, setLocalTranscribeStatus] = useState<TranscribeStatus | null>(null)
  const [activeTtsBackend, setActiveTtsBackend] = useState<'server' | 'browser' | null>(null)

  const autoListenSwitchId = useId()

  const mountedRef = useRef(true)
  const enabledRef = useRef(enabled)
  const mutedRef = useRef(muted)
  const autoListenRef = useRef(autoListen)
  const isRespondingRef = useRef(isResponding)
  const interruptedRef = useRef(false)
  const speechSeqRef = useRef(0)

  const lastSpokenMessageIdRef = useRef<string | null>(latestAssistantMessage?.id ?? null)
  const pendingInitialHydrationRef = useRef(latestAssistantMessage === null)
  const prevEnabledRef = useRef(enabled)
  const prevConversationIdRef = useRef(conversationId)

  const ttsAbortRef = useRef<AbortController | null>(null)
  const activeAudioRef = useRef<HTMLAudioElement | null>(null)
  const activeBlobUrlRef = useRef<string | null>(null)
  const autoListenTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const maxRecordTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const recognitionRef = useRef<SpeechRecognitionInstance | null>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const activeMicModeRef = useRef<'local' | 'webspeech' | null>(null)

  const onTranscriptRef = useRef(onTranscript)
  const onRequestListenRef = useRef(onRequestListen)
  const onErrorRef = useRef(onError)

  useEffect(() => {
    enabledRef.current = enabled
  }, [enabled])
  useEffect(() => {
    mutedRef.current = muted
  }, [muted])
  useEffect(() => {
    autoListenRef.current = autoListen
  }, [autoListen])
  useEffect(() => {
    isRespondingRef.current = isResponding
    if (isResponding) {
      pendingInitialHydrationRef.current = false
    }
  }, [isResponding])
  useEffect(() => {
    onTranscriptRef.current = onTranscript
  }, [onTranscript])
  useEffect(() => {
    onRequestListenRef.current = onRequestListen
  }, [onRequestListen])
  useEffect(() => {
    onErrorRef.current = onError
  }, [onError])

  const browserTtsAvailable = hasBrowserSpeechSynthesis()
  const useServerTts = Boolean(serverTtsAvailable && onSpeakText)
  const ttsAvailable = useServerTts || browserTtsAvailable

  const speechRecognitionCtor = getSpeechRecognitionCtor()
  const localMicConfigured = Boolean(localTranscribeStatus?.localAvailable && canRecordLocally())
  const canUseWebSpeech = Boolean(speechRecognitionCtor)
  const canListenLocally = Boolean(
    onRequestListen || (onTranscript && (localMicConfigured || canUseWebSpeech)),
  )

  useEffect(() => {
    mountedRef.current = true
    let active = true
    void getTranscribeStatus()
      .then((status) => {
        if (active) setLocalTranscribeStatus(status)
      })
      .catch(() => {
        if (active) setLocalTranscribeStatus({ localAvailable: false, backend: null })
      })
    return () => {
      active = false
      mountedRef.current = false
    }
  }, [])

  const clearTimers = useCallback(() => {
    if (autoListenTimerRef.current !== null) {
      clearTimeout(autoListenTimerRef.current)
      autoListenTimerRef.current = null
    }
    if (maxRecordTimerRef.current !== null) {
      clearTimeout(maxRecordTimerRef.current)
      maxRecordTimerRef.current = null
    }
  }, [])

  const revokeActiveAudio = useCallback(() => {
    const audio = activeAudioRef.current
    if (audio) {
      audio.onended = null
      audio.onerror = null
      try {
        audio.pause()
        audio.src = ''
      } catch {
        /* ignore audio teardown errors */
      }
      activeAudioRef.current = null
    }
    const blobUrl = activeBlobUrlRef.current
    if (blobUrl) {
      URL.revokeObjectURL(blobUrl)
      activeBlobUrlRef.current = null
    }
  }, [])

  const stopSpeaking = useCallback(
    (interrupted: boolean) => {
      interruptedRef.current = interrupted
      speechSeqRef.current += 1
      if (autoListenTimerRef.current !== null) {
        clearTimeout(autoListenTimerRef.current)
        autoListenTimerRef.current = null
      }
      if (ttsAbortRef.current) {
        ttsAbortRef.current.abort()
        ttsAbortRef.current = null
      }
      revokeActiveAudio()
      if (hasBrowserSpeechSynthesis()) {
        try {
          window.speechSynthesis.cancel()
        } catch {
          /* ignore browser speechSynthesis cancellation errors */
        }
      }
      if (mountedRef.current) {
        setSpeaking(false)
        setActiveTtsBackend(null)
      }
    },
    [revokeActiveAudio],
  )

  const stopListening = useCallback((abort: boolean) => {
    if (maxRecordTimerRef.current !== null) {
      clearTimeout(maxRecordTimerRef.current)
      maxRecordTimerRef.current = null
    }

    const recognition = recognitionRef.current
    if (recognition) {
      recognitionRef.current = null
      try {
        if (abort) {
          recognition.onresult = null
          recognition.onerror = null
          recognition.onend = null
          recognition.abort()
        } else {
          recognition.stop()
        }
      } catch {
        /* ignore speech recognition stop errors */
      }
    }

    const recorder = recorderRef.current
    if (recorder) {
      if (abort) {
        recorder.onstop = null
        recorder.ondataavailable = null
        recorderRef.current = null
        chunksRef.current = []
      }
      if (recorder.state !== 'inactive') {
        try {
          recorder.stop()
        } catch {
          /* ignore MediaRecorder stop errors */
        }
      }
    }

    if (abort && streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop())
      streamRef.current = null
    }

    activeMicModeRef.current = null
    if (mountedRef.current) {
      setListening(false)
      setInterimText('')
    }
  }, [])

  const startLocalRecording = useCallback(async () => {
    setStatusMessage('')
    onErrorRef.current?.('')
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (!mountedRef.current || !enabledRef.current) {
        stream.getTracks().forEach((track) => track.stop())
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
        if (maxRecordTimerRef.current !== null) {
          clearTimeout(maxRecordTimerRef.current)
          maxRecordTimerRef.current = null
        }
        stream.getTracks().forEach((track) => track.stop())
        if (streamRef.current === stream) streamRef.current = null
        if (recorderRef.current === recorder) recorderRef.current = null
        activeMicModeRef.current = null
        const blob = new Blob(chunksRef.current, { type: mimeType })
        chunksRef.current = []
        if (!mountedRef.current) return
        setListening(false)
        if (blob.size === 0) return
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
            if (!mountedRef.current || !enabledRef.current) return
            const text = res.text.trim()
            if (text) {
              setStatusMessage('')
              onTranscriptRef.current?.(text, { autoSend: autoListenRef.current })
            } else {
              setStatusMessage('No speech recognized — click Listen to try again.')
            }
          })
          .catch((err: unknown) => {
            if (!mountedRef.current) return
            const msg = `Voice transcription failed: ${errorMessage(err)}`
            setStatusMessage(msg)
            onErrorRef.current?.(msg)
          })
          .finally(() => {
            if (mountedRef.current) setTranscribing(false)
          })
      }
      recorderRef.current = recorder
      activeMicModeRef.current = 'local'
      recorder.start()
      setListening(true)
      maxRecordTimerRef.current = setTimeout(() => {
        if (recorderRef.current === recorder && recorder.state !== 'inactive') {
          recorder.stop()
        }
      }, MAX_LOCAL_RECORD_MS)
    } catch (err: unknown) {
      if (!mountedRef.current) return
      const msg = `Microphone access failed: ${errorMessage(err)}`
      setStatusMessage(msg)
      onErrorRef.current?.(msg)
      setListening(false)
    }
  }, [])

  const startWebSpeechListening = useCallback(() => {
    const SpeechCtor = getSpeechRecognitionCtor()
    if (!SpeechCtor) return
    setStatusMessage('')
    onErrorRef.current?.('')
    try {
      const recognition = new SpeechCtor()
      recognition.continuous = false
      recognition.interimResults = true
      recognition.lang = navigator.language || 'en-US'
      let capturedFinal = ''
      let wasAborted = false
      recognition.onresult = (event) => {
        if (!mountedRef.current) return
        let interim = ''
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const result = event.results[i]
          const transcript = result?.[0]?.transcript ?? ''
          if (result?.isFinal) capturedFinal += `${transcript} `
          else interim += transcript
        }
        setInterimText(interim.trim())
      }
      recognition.onerror = (event) => {
        if (!mountedRef.current) return
        const code = event.error ?? 'unknown'
        if (code === 'aborted') {
          wasAborted = true
        } else if (code === 'no-speech') {
          setStatusMessage('No speech detected.')
        } else {
          const msg = `Voice listening error: ${code}`
          setStatusMessage(msg)
          onErrorRef.current?.(msg)
        }
        recognitionRef.current = null
        activeMicModeRef.current = null
        setListening(false)
        setInterimText('')
      }
      recognition.onend = () => {
        recognitionRef.current = null
        activeMicModeRef.current = null
        if (!mountedRef.current) return
        setListening(false)
        setInterimText('')
        if (wasAborted) return
        const finalTrimmed = capturedFinal.trim()
        if (finalTrimmed && enabledRef.current) {
          setStatusMessage('')
          onTranscriptRef.current?.(finalTrimmed, { autoSend: autoListenRef.current })
        }
      }
      recognitionRef.current = recognition
      activeMicModeRef.current = 'webspeech'
      recognition.start()
      setListening(true)
    } catch (err: unknown) {
      activeMicModeRef.current = null
      const msg = `Voice listening failed: ${errorMessage(err)}`
      setStatusMessage(msg)
      onErrorRef.current?.(msg)
      setListening(false)
    }
  }, [])

  const startListeningTurn = useCallback(() => {
    if (!enabledRef.current || disabled || isRespondingRef.current) return
    stopSpeaking(true)
    if (onRequestListenRef.current && !onTranscriptRef.current) {
      onRequestListenRef.current()
      return
    }
    if (localMicConfigured) {
      void startLocalRecording()
    } else if (canUseWebSpeech) {
      startWebSpeechListening()
    } else if (onRequestListenRef.current) {
      onRequestListenRef.current()
    }
  }, [
    canUseWebSpeech,
    disabled,
    localMicConfigured,
    startLocalRecording,
    startWebSpeechListening,
    stopSpeaking,
  ])

  const scheduleAutoListenIfEligible = useCallback(() => {
    if (
      !mountedRef.current ||
      !enabledRef.current ||
      !autoListenRef.current ||
      interruptedRef.current ||
      isRespondingRef.current ||
      !canListenLocally
    ) {
      return
    }
    if (autoListenTimerRef.current !== null) clearTimeout(autoListenTimerRef.current)
    autoListenTimerRef.current = setTimeout(() => {
      autoListenTimerRef.current = null
      if (
        mountedRef.current &&
        enabledRef.current &&
        autoListenRef.current &&
        !interruptedRef.current &&
        !isRespondingRef.current
      ) {
        startListeningTurn()
      }
    }, AUTO_LISTEN_DELAY_MS)
  }, [canListenLocally, startListeningTurn])

  const speakWithBrowser = useCallback(
    (plainText: string, seq: number) => {
      if (!hasBrowserSpeechSynthesis()) {
        if (mountedRef.current && speechSeqRef.current === seq) {
          setSpeaking(false)
          setActiveTtsBackend(null)
          setStatusMessage('Speech playback unavailable in this browser.')
        }
        return
      }

      const chunks = splitSpeechChunks(plainText)
      if (chunks.length === 0) {
        if (mountedRef.current && speechSeqRef.current === seq) {
          setSpeaking(false)
          setActiveTtsBackend(null)
        }
        return
      }

      try {
        window.speechSynthesis.cancel()
      } catch {
        /* ignore cancel errors before speaking */
      }

      setSpeaking(true)
      setActiveTtsBackend('browser')
      setStatusMessage('')

      let chunkIndex = 0
      const speakNextChunk = () => {
        if (!mountedRef.current || speechSeqRef.current !== seq || !enabledRef.current) return
        const chunk = chunks[chunkIndex]
        if (!chunk) {
          setSpeaking(false)
          setActiveTtsBackend(null)
          scheduleAutoListenIfEligible()
          return
        }

        const utterance = new SpeechSynthesisUtterance(chunk)
        utterance.lang = navigator.language || 'en-US'
        utterance.onend = () => {
          if (!mountedRef.current || speechSeqRef.current !== seq) return
          chunkIndex += 1
          speakNextChunk()
        }
        utterance.onerror = (event) => {
          if (!mountedRef.current || speechSeqRef.current !== seq) return
          const errCode = (event as { error?: string }).error
          if (errCode !== 'canceled' && errCode !== 'interrupted') {
            setStatusMessage('Browser speech playback failed.')
          }
          setSpeaking(false)
          setActiveTtsBackend(null)
        }

        try {
          window.speechSynthesis.speak(utterance)
        } catch {
          setSpeaking(false)
          setActiveTtsBackend(null)
          setStatusMessage('Browser speech playback failed.')
        }
      }

      speakNextChunk()
    },
    [scheduleAutoListenIfEligible],
  )

  const speakText = useCallback(
    async (rawMarkdown: string) => {
      const plainText = prepareTextForSpeech(rawMarkdown)
      if (!plainText) return

      stopListening(true)
      stopSpeaking(false)

      const seq = speechSeqRef.current
      interruptedRef.current = false

      if (useServerTts && onSpeakText) {
        const controller = new AbortController()
        ttsAbortRef.current = controller
        setSpeaking(true)
        setActiveTtsBackend('server')
        setStatusMessage('')

        try {
          const blob = await onSpeakText(plainText, {
            voice: defaultVoice,
            signal: controller.signal,
          })
          if (
            controller.signal.aborted ||
            !mountedRef.current ||
            !enabledRef.current ||
            speechSeqRef.current !== seq
          ) {
            return
          }
          ttsAbortRef.current = null
          const blobUrl = URL.createObjectURL(blob)
          activeBlobUrlRef.current = blobUrl
          const audio = new Audio(blobUrl)
          activeAudioRef.current = audio

          audio.onended = () => {
            revokeActiveAudio()
            if (!mountedRef.current || speechSeqRef.current !== seq) return
            setSpeaking(false)
            setActiveTtsBackend(null)
            scheduleAutoListenIfEligible()
          }
          audio.onerror = () => {
            revokeActiveAudio()
            if (!mountedRef.current || speechSeqRef.current !== seq) return
            if (browserTtsAvailable && !interruptedRef.current) {
              speakWithBrowser(plainText, seq)
            } else {
              setSpeaking(false)
              setActiveTtsBackend(null)
              setStatusMessage('Audio playback failed.')
            }
          }

          await audio.play()
          return
        } catch (err: unknown) {
          if (ttsAbortRef.current === controller) ttsAbortRef.current = null
          revokeActiveAudio()
          if (
            isAbortError(err) ||
            !mountedRef.current ||
            !enabledRef.current ||
            speechSeqRef.current !== seq
          ) {
            return
          }
          if (browserTtsAvailable) {
            speakWithBrowser(plainText, seq)
            return
          }
          const msg = `Voice playback failed: ${errorMessage(err)}`
          setSpeaking(false)
          setActiveTtsBackend(null)
          setStatusMessage(msg)
          onErrorRef.current?.(msg)
          return
        }
      }

      speakWithBrowser(plainText, seq)
    },
    [
      browserTtsAvailable,
      defaultVoice,
      onSpeakText,
      revokeActiveAudio,
      scheduleAutoListenIfEligible,
      speakWithBrowser,
      stopListening,
      stopSpeaking,
      useServerTts,
    ],
  )

  // Clean up everything on unmount (zero audio, Blob URL, timer, or mic leaks).
  useEffect(() => {
    return () => {
      mountedRef.current = false
      clearTimers()
      stopSpeaking(true)
      stopListening(true)
    }
  }, [clearTimers, stopListening, stopSpeaking])

  // Stop audio and reset last-spoken message id when switching conversations.
  useEffect(() => {
    if (prevConversationIdRef.current !== conversationId) {
      prevConversationIdRef.current = conversationId
      stopSpeaking(true)
      stopListening(true)
      lastSpokenMessageIdRef.current = latestAssistantMessage?.id ?? null
      pendingInitialHydrationRef.current = latestAssistantMessage === null
      setStatusMessage('')
    }
  }, [conversationId, latestAssistantMessage?.id, stopListening, stopSpeaking])

  // Handle enabling/disabling Voice Mode without speaking stale history.
  useEffect(() => {
    const wasEnabled = prevEnabledRef.current
    prevEnabledRef.current = enabled
    if (enabled && !wasEnabled) {
      lastSpokenMessageIdRef.current = latestAssistantMessage?.id ?? null
      pendingInitialHydrationRef.current = latestAssistantMessage === null
      setStatusMessage('')
    } else if (!enabled && wasEnabled) {
      stopSpeaking(true)
      stopListening(true)
      setStatusMessage('')
    }
  }, [enabled, latestAssistantMessage?.id, stopListening, stopSpeaking])

  // Speak newly completed assistant replies when Voice Mode is enabled and unmuted.
  useEffect(() => {
    if (!enabled || isResponding || !latestAssistantMessage) return
    if (pendingInitialHydrationRef.current) {
      pendingInitialHydrationRef.current = false
      lastSpokenMessageIdRef.current = latestAssistantMessage.id
      return
    }
    if (latestAssistantMessage.id === lastSpokenMessageIdRef.current) return
    lastSpokenMessageIdRef.current = latestAssistantMessage.id
    if (muted || !ttsAvailable) return
    void speakText(latestAssistantMessage.content)
  }, [enabled, isResponding, latestAssistantMessage, muted, speakText, ttsAvailable])

  // Immediate Esc interrupt while speaking or listening.
  const isListeningActive = listening || externalListening
  useEffect(() => {
    if (!enabled || (!speaking && !isListeningActive)) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      stopSpeaking(true)
      stopListening(true)
      setStatusMessage('Interrupted.')
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [enabled, isListeningActive, speaking, stopListening, stopSpeaking])

  const phase: VoicePhase = isListeningActive
    ? 'listening'
    : speaking
      ? 'speaking'
      : isResponding
        ? 'thinking'
        : 'idle'

  function handleToggleVoiceMode() {
    if (!ttsAvailable || disabled) return
    setEnabled(!enabled)
  }

  function handleToggleMute() {
    const nextMuted = !muted
    setMuted(nextMuted)
    if (nextMuted && speaking) {
      stopSpeaking(true)
    }
  }

  function handleListenButtonClick() {
    if (listening) {
      stopListening(false)
      return
    }
    if (externalListening && onRequestListen) {
      onRequestListen()
      return
    }
    startListeningTurn()
  }

  const phaseTagTone =
    phase === 'listening'
      ? 'danger'
      : phase === 'thinking'
        ? 'warn'
        : phase === 'speaking'
          ? 'ok'
          : muted
            ? 'neutral'
            : 'accent'

  const phaseLabel =
    phase === 'listening'
      ? 'Listening'
      : phase === 'thinking'
        ? 'Thinking'
        : phase === 'speaking'
          ? 'Speaking'
          : transcribing
            ? 'Transcribing'
            : muted
              ? 'Muted'
              : 'Voice ready'

  const backendHint =
    activeTtsBackend === 'server' || (useServerTts && !activeTtsBackend)
      ? 'Hub TTS'
      : 'Browser voice'

  const liveMeta = interimText
    ? `“${interimText}”`
    : statusMessage
      ? statusMessage
      : phase === 'speaking'
        ? `${backendHint} · Esc to stop`
        : phase === 'listening'
          ? activeMicModeRef.current === 'local'
            ? 'Recording · click Stop mic to send'
            : 'Speak now · Esc to cancel'
          : backendHint

  if (hideToggle && !enabled) {
    return null
  }

  return (
    <div className="voice-controls">
      {!hideToggle ? (
        <VoiceModeToggleButton
          enabled={enabled}
          available={ttsAvailable}
          disabled={disabled}
          phase={phase}
          onToggle={handleToggleVoiceMode}
        />
      ) : null}

      {enabled ? (
        <div className="voice-status-bar" role="region" aria-label="Voice mode controls">
          <div className="voice-status-left">
            <span className={`voice-phase-dot ${phase}`} aria-hidden="true" />
            <Tag tone={phaseTagTone}>{phaseLabel}</Tag>
            <span className="voice-status-meta" aria-live="polite" title={liveMeta}>
              {liveMeta}
            </span>
          </div>

          <div className="voice-status-actions">
            {speaking ? (
              <Button
                variant="danger"
                size="sm"
                onClick={() => stopSpeaking(true)}
                aria-label="Stop speaking"
                title="Stop speaking immediately (Esc)"
              >
                Stop speaking
              </Button>
            ) : canListenLocally ? (
              <Button
                variant={listening ? 'danger' : 'secondary'}
                size="sm"
                disabled={disabled || isResponding || transcribing}
                onClick={handleListenButtonClick}
                aria-pressed={listening}
                title={listening ? 'Stop recording and transcribe' : 'Speak your next message'}
              >
                {transcribing ? 'Transcribing…' : listening ? 'Stop mic' : 'Listen'}
              </Button>
            ) : null}

            <Button
              variant="ghost"
              size="sm"
              aria-pressed={muted}
              onClick={handleToggleMute}
              title={muted ? 'Unmute spoken assistant replies' : 'Mute spoken assistant replies'}
            >
              {muted ? 'Unmute' : 'Mute'}
            </Button>

            <div className="voice-auto-listen">
              <label className="voice-auto-listen-label" htmlFor={autoListenSwitchId}>
                Auto-listen
              </label>
              <Switch
                id={autoListenSwitchId}
                checked={autoListen}
                onCheckedChange={setAutoListen}
                disabled={disabled || !canListenLocally}
                ariaLabel="Auto-listen after reply"
              />
            </div>

            <Button
              variant="ghost"
              size="sm"
              onClick={() => setEnabled(false)}
              aria-label="Exit Voice Mode"
              title="Turn off Voice Mode"
            >
              Off
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
