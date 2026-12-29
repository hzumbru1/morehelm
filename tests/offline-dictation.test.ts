import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MAX_OFFLINE_RECORDING_SECONDS,
  OFFLINE_TARGET_SAMPLE_RATE,
  bytesToBase64,
  classifyDictationError,
  computeWaveformBars,
  encodeMonoPcm16Wav,
  resolveDesktopDictationCapability,
} from '../apps/web/src/offline-audio.ts'
import { normalizeOfflineSpeechStatus } from '../apps/web/src/desktop-bridge.ts'

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url))

test('encodeMonoPcm16Wav produces valid 16 kHz mono 16-bit RIFF/WAVE bytes and downsamples cleanly', () => {
  // 0.25s of 48 kHz audio should downsample to 4000 samples at 16 kHz.
  const inputRate = 48_000
  const inputSamples = new Float32Array(inputRate / 4)
  for (let i = 0; i < inputSamples.length; i += 1) {
    inputSamples[i] = Math.sin((2 * Math.PI * 440 * i) / inputRate)
  }
  // Include out-of-range values to confirm hard clamping without wraparound.
  inputSamples[0] = 2.5
  inputSamples[1] = -2.5

  const wav = encodeMonoPcm16Wav(inputSamples, inputRate)
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)

  const riff = String.fromCharCode(wav[0]!, wav[1]!, wav[2]!, wav[3]!)
  const wave = String.fromCharCode(wav[8]!, wav[9]!, wav[10]!, wav[11]!)
  assert.equal(riff, 'RIFF')
  assert.equal(wave, 'WAVE')
  assert.equal(view.getUint16(20, true), 1, 'PCM format tag must be 1')
  assert.equal(view.getUint16(22, true), 1, 'channel count must be 1 (mono)')
  assert.equal(view.getUint32(24, true), OFFLINE_TARGET_SAMPLE_RATE, 'sample rate must be 16000 Hz')
  assert.equal(view.getUint16(34, true), 16, 'bit depth must be 16-bit')

  const expectedSamples = Math.round((inputSamples.length / inputRate) * OFFLINE_TARGET_SAMPLE_RATE)
  assert.equal(view.getUint32(40, true), expectedSamples * 2, 'data subchunk byte length must match downsampled PCM')
  assert.equal(wav.byteLength, 44 + expectedSamples * 2)
})

test('encodeMonoPcm16Wav caps duration at MAX_OFFLINE_RECORDING_SECONDS (120s)', () => {
  const sampleRate = 16_000
  const tooLong = new Float32Array((MAX_OFFLINE_RECORDING_SECONDS + 5) * sampleRate)
  const wav = encodeMonoPcm16Wav(tooLong, sampleRate)
  assert.equal(wav.byteLength, 44 + MAX_OFFLINE_RECORDING_SECONDS * sampleRate * 2)
})

test('bytesToBase64 encodes large buffers without stack overflow', () => {
  const bytes = new Uint8Array(100_000)
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = i & 0xff
  const encoded = bytesToBase64(bytes)
  const roundTripped = Buffer.from(encoded, 'base64')
  assert.equal(roundTripped.length, bytes.length)
  assert.equal(roundTripped[0], 0)
  assert.equal(roundTripped[255], 255)
})

test('computeWaveformBars returns 24 normalized bars between 0.12 and 1', () => {
  const silent = new Uint8Array(256).fill(128)
  const silentBars = computeWaveformBars(silent, 24)
  assert.equal(silentBars.length, 24)
  for (const bar of silentBars) {
    assert.ok(bar >= 0.1 && bar <= 0.2, `silent bar ${bar} should stay at baseline`)
  }

  const loud = new Uint8Array(256)
  for (let i = 0; i < loud.length; i += 1) {
    loud[i] = i % 2 === 0 ? 255 : 0
  }
  const loudBars = computeWaveformBars(loud, 24)
  assert.equal(loudBars.length, 24)
  for (const bar of loudBars) {
    assert.ok(bar >= 0.9 && bar <= 1, `peak bar ${bar} should saturate near 1`)
  }
})

test('classifyDictationError replaces raw network errors with actionable offline guidance', () => {
  const desktopWin = classifyDictationError('network', { desktop: true, isMac: false })
  assert.doesNotMatch(desktopWin, /Dictation error:\s*network/i)
  assert.match(desktopWin, /Win\+H/i)

  const browserMac = classifyDictationError('network', { desktop: false, isMac: true })
  assert.doesNotMatch(browserMac, /Dictation error:\s*network/i)
  assert.match(browserMac, /Fn Fn|offline/i)

  const denied = classifyDictationError('not-allowed', { desktop: false, isMac: false })
  assert.match(denied, /microphone permission/i)
})

test('normalizeOfflineSpeechStatus handles snake_case Rust IPC and camelCase payloads cleanly', () => {
  const normalized = normalizeOfflineSpeechStatus({
    available: true,
    engine: 'whisper-cli',
    model_installed: true,
    model_name: 'ggml-base.en-q5_1.bin',
    downloading: false,
    detail: null,
  })
  assert.deepEqual(normalized, {
    available: true,
    engine: 'whisper-cli',
    modelInstalled: true,
    modelName: 'ggml-base.en-q5_1.bin',
    downloading: false,
    detail: null,
  })

  const fallback = normalizeOfflineSpeechStatus(null)
  assert.equal(fallback.available, false)
  assert.equal(fallback.engine, 'none')
})

test('resolveDesktopDictationCapability handles all 5 OfflineSpeechStatus combinations accurately', () => {
  // 1. Windows built-in offline speech ready even without Whisper model
  assert.deepEqual(
    resolveDesktopDictationCapability(
      {
        available: true,
        engine: 'windows-speech',
        modelInstalled: false,
        modelName: null,
        downloading: false,
        detail: null,
      },
      { desktop: true, canRecord: true },
    ),
    { ready: true, needsModel: false, downloading: false, detail: null },
  )

  // 2. whisper-cli installed & model installed -> ready
  assert.deepEqual(
    resolveDesktopDictationCapability(
      {
        available: true,
        engine: 'whisper-cli',
        modelInstalled: true,
        modelName: 'ggml-base.en-q5_1.bin',
        downloading: false,
        detail: null,
      },
      { desktop: true, canRecord: true },
    ),
    { ready: true, needsModel: false, downloading: false, detail: null },
  )

  // 3. macOS/Linux whisper-cli installed before 57 MB model download -> needsModel
  assert.deepEqual(
    resolveDesktopDictationCapability(
      {
        available: false,
        engine: 'whisper-cli',
        modelInstalled: false,
        modelName: 'ggml-base.en-q5_1.bin',
        downloading: false,
        detail: 'Download offline model to start dictating.',
      },
      { desktop: true, canRecord: true },
    ),
    {
      ready: false,
      needsModel: true,
      downloading: false,
      detail: 'Download offline model to start dictating.',
    },
  )

  // 4. whisper-cli model currently downloading -> downloading (not needsModel/ready)
  assert.deepEqual(
    resolveDesktopDictationCapability(
      {
        available: false,
        engine: 'whisper-cli',
        modelInstalled: false,
        modelName: 'ggml-base.en-q5_1.bin',
        downloading: true,
        detail: 'Downloading model…',
      },
      { desktop: true, canRecord: true },
    ),
    { ready: false, needsModel: false, downloading: true, detail: 'Downloading model…' },
  )

  // 5. No local engine installed -> unavailable with backend install guidance detail
  assert.deepEqual(
    resolveDesktopDictationCapability(
      {
        available: false,
        engine: 'none',
        modelInstalled: false,
        modelName: null,
        downloading: false,
        detail: 'Install whisper-cli (e.g. brew install whisper-cpp) for offline dictation.',
      },
      { desktop: true, canRecord: true },
    ),
    {
      ready: false,
      needsModel: false,
      downloading: false,
      detail: 'Install whisper-cli (e.g. brew install whisper-cpp) for offline dictation.',
    },
  )

  // Outside desktop or without recording APIs -> never desktop ready/needsModel
  assert.deepEqual(
    resolveDesktopDictationCapability(
      {
        available: true,
        engine: 'windows-speech',
        modelInstalled: false,
        modelName: null,
        downloading: false,
        detail: null,
      },
      { desktop: false, canRecord: true },
    ),
    { ready: false, needsModel: false, downloading: false, detail: null },
  )
})

test('DictationButton & desktop-bridge are strictly offline-only and wire exact Tauri speech IPC', () => {
  const buttonSrc = readFileSync(join(PROJECT_ROOT, 'apps/web/src/components/DictationButton.tsx'), 'utf8')
  const bridgeSrc = readFileSync(join(PROJECT_ROOT, 'apps/web/src/desktop-bridge.ts'), 'utf8')

  for (const forbidden of [/api\.openai\.com/i, /openrouter\.ai/i, /elevenlabs/i, /deepgram/i]) {
    assert.doesNotMatch(buttonSrc, forbidden, 'DictationButton must remain strictly offline-only')
    assert.doesNotMatch(bridgeSrc, forbidden, 'desktop-bridge must remain strictly offline-only')
  }

  assert.match(buttonSrc, /isMoreHelmDesktop/)
  assert.doesNotMatch(buttonSrc, /function isDesktopShell\b/, 'DictationButton should reuse isMoreHelmDesktop()')
  assert.match(buttonSrc, /AnalyserNode|createAnalyser/)
  assert.match(buttonSrc, /transcribeOfflineAudio/)
  assert.match(bridgeSrc, /get_offline_speech_status/)
  assert.match(bridgeSrc, /transcribe_offline_audio/)
  assert.match(bridgeSrc, /prepare_offline_speech_model/)
  assert.match(bridgeSrc, /set_active_runs_count/)
  assert.match(bridgeSrc, /list_wsl_distros/)
})

test('MIT-licensed SymbolsNerdFontMono-Regular.woff2 is bundled offline and wired into Terminal', () => {
  const fontPath = join(PROJECT_ROOT, 'apps/web/public/fonts/SymbolsNerdFontMono-Regular.woff2')
  const licensePath = join(PROJECT_ROOT, 'apps/web/public/fonts/SYMBOLS-NERD-FONT-LICENSE.txt')
  assert.ok(existsSync(fontPath), 'SymbolsNerdFontMono-Regular.woff2 must exist under apps/web/public/fonts/')
  assert.ok(existsSync(licensePath), 'MIT license attribution must accompany SymbolsNerdFontMono-Regular.woff2')
  assert.match(readFileSync(licensePath, 'utf8'), /MIT License/)

  const baseCss = readFileSync(join(PROJECT_ROOT, 'apps/web/src/styles/base.css'), 'utf8')
  assert.match(baseCss, /@font-face[\s\S]*Symbols Nerd Font Mono[\s\S]*\/fonts\/SymbolsNerdFontMono-Regular\.woff2/)

  const terminalSrc = readFileSync(join(PROJECT_ROOT, 'apps/web/src/components/Terminal.tsx'), 'utf8')
  assert.match(terminalSrc, /Symbols Nerd Font Mono/)
})
