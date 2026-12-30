import { useEffect, useRef, useState } from 'react'
import type { TranscribeStatus } from '@morehelm/shared'
import { errorMessage, getTranscribeStatus, transcribeAudio } from '../api.js'
import {
  getOfflineSpeechStatus,
  isMoreHelmDesktop,
  prepareOfflineSpeechModel,
  transcribeOfflineAudio,
  type OfflineSpeechStatus,
} from '../desktop-bridge.js'
import {
  MAX_OFFLINE_RECORDING_SECONDS,
  bytesToBase64,
  classifyDictationError,
  computeWaveformBars,
  encodeMonoPcm16Wav,
  resolveDesktopDictationCapability,
} from '../offline-audio.js'
import { Icon } from '../ui/index.js'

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

const WAVEFORM_BAR_COUNT = 24
const IDLE_BARS: readonly number[] = Array.from({ length: WAVEFORM_BAR_COUNT }, () => 0.14)

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor
    webkitSpeechRecognition?: SpeechRecognitionCtor
  }
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null
}

function isLikelyMac(): boolean {
  if (typeof navigator === 'undefined') return false
  return /mac/i.test(navigator.platform || navigator.userAgent || '')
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
  return ''
}

async function blobToBase64(blob: Blob): Promise<string> {
  return bytesToBase64(new Uint8Array(await blob.arrayBuffer()))
}

async function decodeBlobToMonoWavBase64(blob: Blob): Promise<string> {
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!AudioCtx) {
    throw new Error('Audio decoding is unavailable in this WebView.')
  }
  const ctx = new AudioCtx()
  try {
    const arrayBuffer = await blob.arrayBuffer()
    const audioBuffer = await ctx.decodeAudioData(arrayBuffer.slice(0))
    const mono = new Float32Array(audioBuffer.length)
    const channels = Math.max(1, audioBuffer.numberOfChannels)
    for (let ch = 0; ch < channels; ch += 1) {
      const data = audioBuffer.getChannelData(ch)
      for (let i = 0; i < data.length; i += 1) {
        mono[i] = (mono[i] ?? 0) + (data[i] ?? 0) / channels
      }
    }
    const wavBytes = encodeMonoPcm16Wav(mono, audioBuffer.sampleRate)
    return bytesToBase64(wavBytes)
  } finally {
    void ctx.close().catch(() => {})
  }
}

interface DictationButtonProps {
  disabled?: boolean
  /** Render as a fixed-width icon button inside the chat composer bar. */
  compact?: boolean
  /** Append finalized dictated text into the composer. */
  onTranscript: (text: string) => void
  /** Optional error callback rendered near the composer. */
  onError?: (message: string) => void
}

/**
 * Strictly offline voice dictation toggle for the chat composer.
 *
 * Priority order (zero cloud speech APIs):
 * 1. Native desktop offline speech (`transcribe_offline_audio` via Tauri IPC)
 * 2. Local hub transcription (`POST /api/transcribe` via `LOCAL_TRANSCRIBE_*`)
 * 3. Browser Web Speech API (ONLY outside Tauri desktop shells where WebViews
 *    otherwise fail with `Dictation error: network`)
 */
export function DictationButton({
  disabled,
  compact = false,
  onTranscript,
  onError,
}: DictationButtonProps) {
  const desktop = isMoreHelmDesktop()
  const mac = isLikelyMac()
  const [desktopSpeech, setDesktopSpeech] = useState<OfflineSpeechStatus | null>(null)
  const [localStatus, setLocalStatus] = useState<TranscribeStatus | null>(null)
  const [listening, setListening] = useState(false)
  const [transcribing, setTranscribing] = useState(false)
  const [preparingModel, setPreparingModel] = useState(false)
  const [interim, setInterim] = useState('')
  const [inlineNote, setInlineNote] = useState('')
  const [localFailed, setLocalFailed] = useState(false)
  const [useBrowserFallback, setUseBrowserFallback] = useState(false)
  const [bars, setBars] = useState<readonly number[]>(IDLE_BARS)

  const mountedRef = useRef(true)
  const activeModeRef = useRef<'desktop' | 'hub' | 'webspeech' | null>(null)
  const recognitionRef = useRef<SpeechRecognitionInstance | null>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const audioCtxRef = useRef<AudioContext | null>(null)
  const rafRef = useRef<number | null>(null)
  const maxTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  function stopVisualizer() {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    if (maxTimerRef.current !== null) {
      clearTimeout(maxTimerRef.current)
      maxTimerRef.current = null
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => {})
      audioCtxRef.current = null
    }
    if (mountedRef.current) setBars(IDLE_BARS)
  }

  function startVisualizer(stream: MediaStream) {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AudioCtx) return
    try {
      const ctx = new AudioCtx()
      const source = ctx.createMediaStreamSource(stream)
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 256
      analyser.smoothingTimeConstant = 0.65
      source.connect(analyser)
      audioCtxRef.current = ctx
      const timeDomain = new Uint8Array(analyser.fftSize)

      const tick = () => {
        if (!mountedRef.current || !audioCtxRef.current) return
        analyser.getByteTimeDomainData(timeDomain)
        setBars(computeWaveformBars(timeDomain, WAVEFORM_BAR_COUNT))
        rafRef.current = requestAnimationFrame(tick)
      }
      rafRef.current = requestAnimationFrame(tick)
    } catch {
      /* recording still works without live bars */
    }
  }

  useEffect(() => {
    mountedRef.current = true
    let active = true

    if (desktop) {
      void getOfflineSpeechStatus().then((status) => {
        if (active) setDesktopSpeech(status)
      })
    }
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
      stopVisualizer()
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
  }, [desktop])

  const SpeechCtor = desktop ? null : getSpeechRecognitionCtor()
  const canRecord = canRecordLocally()
  const desktopCap = resolveDesktopDictationCapability(desktopSpeech, { desktop, canRecord })
  const desktopSpeechReady = desktopCap.ready
  const desktopNeedsModel = desktopCap.needsModel
  const desktopDownloading = desktopCap.downloading
  const hubLocalReady = Boolean(localStatus?.localAvailable && canRecord && !useBrowserFallback)
  const canUseWebSpeech = Boolean(!desktop && SpeechCtor)
  const showBrowserFallbackAction =
    localFailed && !useBrowserFallback && canUseWebSpeech && !desktop && !listening && !transcribing
  const hasOfflineBackend =
    desktopSpeechReady || hubLocalReady || desktopNeedsModel || desktopDownloading
  const supported = hasOfflineBackend || canUseWebSpeech

  function reportIssue(message: string) {
    setInlineNote(message)
    onError?.('')
  }

  function stopMediaRecording() {
    const recorder = recorderRef.current
    if (recorder && recorder.state !== 'inactive') {
      recorder.stop()
    }
    stopVisualizer()
    activeModeRef.current = null
    setListening(false)
  }

  async function handlePrepareOfflineModel() {
    if (preparingModel || desktopDownloading) return
    setPreparingModel(true)
    setInlineNote('')
    try {
      const next = await prepareOfflineSpeechModel()
      if (!mountedRef.current) return
      setDesktopSpeech(next)
      if (!next.available) {
        reportIssue(
          next.detail ?? `Offline speech model not ready — or press ${mac ? 'Fn Fn' : 'Win+H'}.`,
        )
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return
      reportIssue(classifyDictationError(errorMessage(err), { desktop, isMac: mac }))
    } finally {
      if (mountedRef.current) setPreparingModel(false)
    }
  }

  async function startLocalRecording(target: 'desktop' | 'hub') {
    setInlineNote('')
    onError?.('')
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (!mountedRef.current) {
        stream.getTracks().forEach((t) => t.stop())
        return
      }
      streamRef.current = stream
      startVisualizer(stream)
      const preferredMimeType = pickAudioMimeType()
      const recorder = preferredMimeType
        ? new MediaRecorder(stream, { mimeType: preferredMimeType })
        : new MediaRecorder(stream)
      chunksRef.current = []
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data)
      }
      recorder.onstop = () => {
        stopVisualizer()
        stream.getTracks().forEach((t) => t.stop())
        streamRef.current = null
        recorderRef.current = null
        const resolvedMimeType = recorder.mimeType || preferredMimeType || 'audio/webm'
        const blob = new Blob(chunksRef.current, { type: resolvedMimeType })
        chunksRef.current = []
        if (!mountedRef.current) return
        if (blob.size === 0) {
          reportIssue('No audio captured — check your microphone and try again.')
          return
        }
        setTranscribing(true)
        const transcribePromise =
          target === 'desktop'
            ? decodeBlobToMonoWavBase64(blob).then((wavBase64) =>
                transcribeOfflineAudio({
                  wavBase64,
                  language: navigator.language || null,
                }),
              )
            : blobToBase64(blob).then((audioBase64) =>
                transcribeAudio({
                  audioBase64,
                  mimeType: resolvedMimeType,
                  language: navigator.language || undefined,
                }),
              )

        void transcribePromise
          .then((res) => {
            if (!mountedRef.current) return
            const text = res.text.trim()
            if (text) {
              setLocalFailed(false)
              setInlineNote('')
              onTranscript(text)
            } else {
              setLocalFailed(true)
              reportIssue(
                canUseWebSpeech && !desktop
                  ? 'No speech recognized locally — try again, or use browser dictation.'
                  : 'No speech detected — try speaking closer to your mic.',
              )
            }
          })
          .catch((err: unknown) => {
            if (!mountedRef.current) return
            setLocalFailed(true)
            reportIssue(classifyDictationError(errorMessage(err), { desktop, isMac: mac }))
          })
          .finally(() => {
            if (mountedRef.current) setTranscribing(false)
          })
      }
      recorderRef.current = recorder
      activeModeRef.current = target
      recorder.start()
      setListening(true)
      maxTimerRef.current = setTimeout(() => {
        if (recorderRef.current && recorderRef.current.state !== 'inactive') {
          stopMediaRecording()
        }
      }, MAX_OFFLINE_RECORDING_SECONDS * 1000)
    } catch (err: unknown) {
      if (!mountedRef.current) return
      stopVisualizer()
      activeModeRef.current = null
      setListening(false)
      reportIssue(classifyDictationError(errorMessage(err), { desktop, isMac: mac }))
    }
  }

  function startWebSpeech() {
    if (!SpeechCtor) return
    setInlineNote('')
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
        if (code !== 'aborted') {
          reportIssue(classifyDictationError(code, { desktop: false, isMac: mac }))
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
      reportIssue(classifyDictationError(errorMessage(err), { desktop: false, isMac: mac }))
      setListening(false)
    }
  }

  function stopWebSpeech() {
    recognitionRef.current?.stop()
    activeModeRef.current = null
    setListening(false)
    setInterim('')
  }

  function handleEnableBrowserFallback() {
    if (desktop || transcribing || listening || !canUseWebSpeech) return
    setUseBrowserFallback(true)
    setLocalFailed(false)
    setInlineNote('')
    startWebSpeech()
  }

  function handleClick() {
    if (transcribing || preparingModel || desktopDownloading) return
    if (listening) {
      if (activeModeRef.current === 'desktop' || activeModeRef.current === 'hub') {
        stopMediaRecording()
      } else {
        stopWebSpeech()
      }
      return
    }
    if (desktopSpeechReady) {
      void startLocalRecording('desktop')
    } else if (hubLocalReady) {
      void startLocalRecording('hub')
    } else if (desktopNeedsModel) {
      void handlePrepareOfflineModel()
    } else if (canUseWebSpeech) {
      startWebSpeech()
    } else {
      reportIssue(
        desktopCap.detail ?? classifyDictationError('network', { desktop, isMac: mac }),
      )
    }
  }

  const osShortcut = mac ? 'Fn Fn' : 'Win+H'
  const title = !supported
    ? desktopCap.detail ?? `Offline dictation not configured — set up local speech or press ${osShortcut}`
    : desktopSpeechReady
      ? listening
        ? 'Stop recording and transcribe offline'
        : `Dictate offline (${desktopSpeech?.engine ?? 'local'})`
      : hubLocalReady
        ? listening
          ? 'Stop recording and transcribe locally'
          : `Dictate (${localStatus?.label ?? 'local hub'})`
        : desktopDownloading
          ? 'Downloading offline speech model…'
          : desktopNeedsModel
            ? 'Download offline speech model to enable local dictation'
            : listening
              ? 'Stop dictation'
              : 'Dictate'

  const showWaveform =
    listening && (activeModeRef.current === 'desktop' || activeModeRef.current === 'hub')
  const showPreparing = preparingModel || desktopDownloading
  const showCapsule = showWaveform || transcribing || showPreparing || Boolean(inlineNote) || Boolean(interim)

  return (
    <span className="dictation-wrap">
      {showCapsule ? (
        <div
          className={inlineNote ? 'dictation-capsule dictation-capsule-note' : 'dictation-capsule'}
          role={inlineNote ? 'status' : undefined}
          aria-live="polite"
        >
          {showWaveform ? (
            <>
              <span className="dictation-rec-dot" aria-hidden="true" />
              <span className="dictation-waveform" aria-label="Recording audio level">
                {bars.map((level, idx) => (
                  <span
                    key={idx}
                    className="dictation-wave-bar"
                    style={{ transform: `scaleY(${level})` }}
                  />
                ))}
              </span>
              <span className="dictation-capsule-label">Listening</span>
            </>
          ) : transcribing ? (
            <span className="dictation-capsule-label">Transcribing locally…</span>
          ) : showPreparing ? (
            <span className="dictation-capsule-label">Preparing offline speech model…</span>
          ) : interim ? (
            <span className="dictation-capsule-label">“{interim}”</span>
          ) : inlineNote ? (
            <>
              <span className="dictation-capsule-note-text">{inlineNote}</span>
              {showBrowserFallbackAction ? (
                <button
                  type="button"
                  className="ghost small"
                  disabled={disabled}
                  onClick={handleEnableBrowserFallback}
                >
                  Use browser dictation
                </button>
              ) : null}
              <button
                type="button"
                className="dictation-capsule-dismiss"
                aria-label="Dismiss dictation notice"
                onClick={() => {
                  setInlineNote('')
                  setLocalFailed(false)
                }}
              >
                <Icon name="x" size={12} />
              </button>
            </>
          ) : null}
        </div>
      ) : null}

      <button
        type="button"
        className={
          compact
            ? listening
              ? 'composer-icon-btn dictation-btn-fixed danger'
              : 'composer-icon-btn dictation-btn-fixed ghost'
            : listening
              ? 'danger'
              : 'ghost'
        }
        disabled={disabled || transcribing || showPreparing}
        aria-pressed={listening}
        aria-label={
          showPreparing
            ? 'Preparing offline speech model'
            : transcribing
              ? 'Transcribing audio'
              : listening
                ? 'Stop dictation'
                : 'Dictate'
        }
        title={title}
        onClick={handleClick}
      >
        {compact ? (
          <Icon name={listening ? 'square' : 'mic'} size={16} />
        ) : showPreparing ? (
          'Preparing…'
        ) : transcribing ? (
          'Transcribing…'
        ) : listening ? (
          'Stop mic'
        ) : (
          'Dictate'
        )}
      </button>
    </span>
  )
}
