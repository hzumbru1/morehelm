/**
 * Pure offline audio encoding, live waveform analysis, and user-friendly
 * dictation error classification helpers.
 *
 * Strictly offline: zero cloud speech endpoints.
 */

export const OFFLINE_TARGET_SAMPLE_RATE = 16_000
export const MAX_OFFLINE_RECORDING_SECONDS = 120

/**
 * Downsample mono Float32 PCM samples to 16 kHz and encode as a standard
 * 16-bit signed little-endian RIFF/WAVE file, capped at 120 seconds.
 */
export function encodeMonoPcm16Wav(
  samples: Float32Array,
  inputSampleRate: number,
  targetSampleRate = OFFLINE_TARGET_SAMPLE_RATE,
): Uint8Array {
  const safeInputRate =
    Number.isFinite(inputSampleRate) && inputSampleRate > 0 ? inputSampleRate : targetSampleRate
  const ratio = safeInputRate / targetSampleRate
  const rawOutputLength = Math.max(0, Math.round(samples.length / ratio))
  const maxSamples = MAX_OFFLINE_RECORDING_SECONDS * targetSampleRate
  const outputLength = Math.min(rawOutputLength, maxSamples)

  const dataByteLength = outputLength * 2
  const buffer = new ArrayBuffer(44 + dataByteLength)
  const view = new DataView(buffer)
  const bytes = new Uint8Array(buffer)

  writeAscii(view, 0, 'RIFF')
  view.setUint32(4, 36 + dataByteLength, true)
  writeAscii(view, 8, 'WAVE')
  writeAscii(view, 12, 'fmt ')
  view.setUint32(16, 16, true) // PCM format chunk size
  view.setUint16(20, 1, true) // PCM linear quantization
  view.setUint16(22, 1, true) // Mono
  view.setUint32(24, targetSampleRate, true)
  view.setUint32(28, targetSampleRate * 2, true) // Byte rate (sampleRate * channels * bytesPerSample)
  view.setUint16(32, 2, true) // Block align
  view.setUint16(34, 16, true) // Bits per sample
  writeAscii(view, 36, 'data')
  view.setUint32(40, dataByteLength, true)

  let offset = 44
  for (let i = 0; i < outputLength; i += 1) {
    let sample = 0
    if (ratio === 1) {
      sample = samples[i] ?? 0
    } else {
      const start = Math.floor(i * ratio)
      const end = Math.min(samples.length, Math.max(start + 1, Math.floor((i + 1) * ratio)))
      let sum = 0
      for (let j = start; j < end; j += 1) {
        sum += samples[j] ?? 0
      }
      sample = sum / (end - start)
    }
    const clamped = Math.max(-1, Math.min(1, sample))
    const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff)
    view.setInt16(offset, int16, true)
    offset += 2
  }

  return bytes
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i))
  }
}

/** Chunked Uint8Array -> base64 encoder safe for multi-megabyte WAV clips. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize)
    let chunk = ''
    for (let j = 0; j < slice.length; j += 1) {
      chunk += String.fromCharCode(slice[j]!)
    }
    binary += chunk
  }
  return btoa(binary)
}

/**
 * Convert Web Audio `AnalyserNode.getByteTimeDomainData` samples (0..255,
 * centered at 128) into `barCount` normalized bar heights in `[0.14, 1]`.
 */
export function computeWaveformBars(timeDomain: Uint8Array, barCount = 24): number[] {
  const safeCount = Math.max(1, Math.floor(barCount))
  if (timeDomain.length === 0) {
    return Array.from({ length: safeCount }, () => 0.14)
  }
  const bars: number[] = []
  const step = timeDomain.length / safeCount
  for (let i = 0; i < safeCount; i += 1) {
    const start = Math.floor(i * step)
    const end = Math.max(start + 1, Math.min(timeDomain.length, Math.floor((i + 1) * step)))
    let peak = 0
    for (let j = start; j < end; j += 1) {
      const deviation = Math.abs((timeDomain[j]! - 128) / 128)
      if (deviation > peak) peak = deviation
    }
    const boosted = Math.min(1, Math.pow(peak, 0.72) * 1.15)
    bars.push(Number(Math.max(0.14, Math.min(1, boosted)).toFixed(3)))
  }
  return bars
}

/**
 * Translate raw speech/audio errors into concise, actionable offline guidance.
 * Never surfaces raw `Dictation error: network`.
 */
export function classifyDictationError(
  rawCodeOrMessage: string,
  options: { desktop: boolean; isMac: boolean },
): string {
  const code = rawCodeOrMessage.trim().toLowerCase()
  const osShortcut = options.isMac ? 'Fn Fn' : 'Win+H'

  if (code === 'no-speech') {
    return 'No speech detected — try speaking closer to your mic.'
  }
  if (code === 'not-allowed' || code === 'permission-denied' || code.includes('permission')) {
    return 'Microphone permission denied — allow mic access and try again.'
  }
  if (code === 'audio-capture' || code.includes('notfounderror') || code.includes('no microphone')) {
    return 'No microphone found — check your audio input device.'
  }
  if (code === 'network' || code === 'service-not-allowed' || code.includes('network')) {
    return options.desktop
      ? `Offline dictation needs local speech setup, or use OS dictation (${osShortcut}).`
      : `Browser speech is offline-unavailable — configure local hub dictation or use OS dictation (${osShortcut}).`
  }
  return `Offline dictation unavailable — check local setup or press ${osShortcut}.`
}

export interface DesktopDictationStatusLike {
  available: boolean
  engine: string
  modelInstalled: boolean
  downloading: boolean
  detail: string | null
}

export interface DesktopDictationCapability {
  ready: boolean
  needsModel: boolean
  downloading: boolean
  detail: string | null
}

/**
 * Resolve desktop offline dictation capability across all backend states:
 * - `available: true` (e.g. Windows built-in `windows-speech` without Whisper
 *   model, or `whisper-cli` with model installed) -> `ready: true`
 * - `available: false` + `engine: 'whisper-cli'` + `downloading: true` -> `downloading: true`
 * - `available: false` + `engine: 'whisper-cli'` + `!modelInstalled` -> `needsModel: true`
 * - otherwise unavailable, preserving backend `detail` guidance when present
 */
export function resolveDesktopDictationCapability(
  status: DesktopDictationStatusLike | null,
  options: { desktop: boolean; canRecord: boolean },
): DesktopDictationCapability {
  if (!options.desktop || !options.canRecord || !status) {
    return { ready: false, needsModel: false, downloading: false, detail: null }
  }
  const detail = status.detail && status.detail.trim() ? status.detail.trim() : null
  if (status.available) {
    return { ready: true, needsModel: false, downloading: false, detail }
  }
  if (status.downloading) {
    return { ready: false, needsModel: false, downloading: true, detail }
  }
  const needsModel = status.engine === 'whisper-cli' && !status.modelInstalled
  return { ready: false, needsModel, downloading: false, detail }
}
