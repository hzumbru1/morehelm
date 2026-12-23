/**
 * Local audio transcription for composer dictation.
 *
 * Keeps voice audio strictly on the user's own infrastructure when configured:
 *   1. `LOCAL_TRANSCRIBE_URL` — local/private OpenAI-compatible transcription
 *      endpoint (e.g. `whisper.cpp --server`, `faster-whisper-server`,
 *      `speaches`, `mlx-whisper` at `http://127.0.0.1:8080/v1/audio/transcriptions`),
 *      with optional `LOCAL_TRANSCRIBE_MODEL` (default `whisper-1`) and
 *      optional `LOCAL_TRANSCRIBE_API_KEY`.
 *   2. `LOCAL_TRANSCRIBE_CMD` — local CLI command template (parsed without a
 *      shell, `{file}` replaced with a mode-0600 temp audio file that is always
 *      deleted in `finally`).
 *
 * Transcription is the most CPU-expensive thing a member can ask the
 * hub to do, so it runs under a concurrency budget (#52): a global cap
 * plus a per-user cap, with excess requests refused `429` immediately
 * rather than queued (a queue would just move the saturation into
 * memory and stale recordings). The CLI child gets a minimal
 * allowlisted environment, never the hub's secrets. Status probes the
 * HTTP backend before calling it available (#65) — cached, with
 * concurrent probes sharing one in-flight check — and every failed
 * transcription (network, non-2xx, malformed body) records the backend
 * as down until the cache expires and a fresh probe says otherwise.
 */
import { execFile } from 'node:child_process'
import { accessSync, constants as fsConstants } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import type { TranscribeResult, TranscribeStatus, VoiceCapabilities } from '@overseeker/shared'
import {
  SsrfBlockedError,
  SsrfRedirectError,
  SsrfResponseTooLargeError,
  ssrfSafeFetch,
  validateOutboundUrl,
  type DnsLookupFn,
} from './ssrf.js'
import { BadRequestError, HttpError } from './tenancy.js'

const execFileAsync = promisify(execFile)

export const LOCAL_TRANSCRIBE_URL_ENV = 'LOCAL_TRANSCRIBE_URL'
export const LOCAL_TRANSCRIBE_MODEL_ENV = 'LOCAL_TRANSCRIBE_MODEL'
export const LOCAL_TRANSCRIBE_API_KEY_ENV = 'LOCAL_TRANSCRIBE_API_KEY'
export const LOCAL_TRANSCRIBE_CMD_ENV = 'LOCAL_TRANSCRIBE_CMD'
/** Global in-flight transcription cap (default {@link DEFAULT_TRANSCRIBE_MAX_CONCURRENT}). */
export const LOCAL_TRANSCRIBE_MAX_CONCURRENT_ENV = 'LOCAL_TRANSCRIBE_MAX_CONCURRENT'
/** Per-user in-flight transcription cap (default {@link DEFAULT_TRANSCRIBE_MAX_CONCURRENT_PER_USER}). */
export const LOCAL_TRANSCRIBE_MAX_CONCURRENT_PER_USER_ENV = 'LOCAL_TRANSCRIBE_MAX_CONCURRENT_PER_USER'

/**
 * Whisper-class models saturate a core (or a GPU) per request; two at
 * once is already generous for a hub that also serves chat, and one
 * per user means a single member cannot occupy both slots.
 */
export const DEFAULT_TRANSCRIBE_MAX_CONCURRENT = 2
export const DEFAULT_TRANSCRIBE_MAX_CONCURRENT_PER_USER = 1

export const MAX_AUDIO_BYTES = 10 * 1024 * 1024 // 10 MB decoded
export const MAX_TRANSCRIBE_BODY_BYTES = 14 * 1024 * 1024 // base64 + JSON envelope

const ALLOWED_AUDIO_MIME_TYPES: Record<string, string> = {
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/m4a': 'm4a',
  'audio/flac': 'flac',
}

/** Total transcription deadline override (ms); see {@link TRANSCRIBE_TIMEOUT_MS}. */
export const LOCAL_TRANSCRIBE_TIMEOUT_MS_ENV = 'LOCAL_TRANSCRIBE_TIMEOUT_MS'
/**
 * Total deadline for one transcription, HTTP or CLI. For HTTP it
 * covers connect, headers AND the whole body: the abort timer used
 * to be cleared as soon as headers arrived, so a backend that
 * stalled mid-body held its concurrency slot until the hub restarted.
 */
const TRANSCRIBE_TIMEOUT_MS = 60_000
/**
 * Hard cap on an HTTP backend's response body, matching the CLI
 * backend's maxBuffer. A transcript of 10 MB of audio is kilobytes;
 * megabytes of response is a broken or hostile backend, and none of
 * it should land in hub memory.
 */
export const MAX_TRANSCRIBE_RESPONSE_BYTES = 4 * 1024 * 1024
const PROBE_CACHE_TTL_MS = 15_000
const PROBE_TIMEOUT_MS = 1_500

const urlReachabilityCache = new Map<string, { ok: boolean; checkedAt: number }>()
const urlProbesInFlight = new Map<string, Promise<boolean>>()

/** Clear cached HTTP reachability results (for tests). */
export function resetTranscribeProbeCache(): void {
  urlReachabilityCache.clear()
  urlProbesInFlight.clear()
}

function recordUrlReachability(url: string, ok: boolean): void {
  urlReachabilityCache.set(url, { ok, checkedAt: Date.now() })
}

function getCachedUrlReachability(url: string): boolean | null {
  const entry = urlReachabilityCache.get(url)
  if (!entry) return null
  if (Date.now() - entry.checkedAt > PROBE_CACHE_TTL_MS) {
    urlReachabilityCache.delete(url)
    return null
  }
  return entry.ok
}

function canExecutePath(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Verify that a configured CLI executable exists on disk or in PATH. */
function commandBinaryExists(bin: string, env: NodeJS.ProcessEnv): boolean {
  if (!bin) return false
  if (isAbsolute(bin) || bin.includes('/') || bin.includes('\\')) {
    return canExecutePath(bin)
  }
  const pathEnv = env.PATH ?? env.Path ?? process.env.PATH ?? ''
  const dirs = pathEnv.split(delimiter).filter(Boolean)
  const exts =
    process.platform === 'win32'
      ? (env.PATHEXT ?? process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM')
          .split(';')
          .filter(Boolean)
      : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, ext && !bin.toLowerCase().endsWith(ext.toLowerCase()) ? `${bin}${ext}` : bin)
      if (canExecutePath(candidate)) return true
    }
  }
  return false
}

/**
 * Lightweight TCP reachability probe for `LOCAL_TRANSCRIBE_URL`. Updates the
 * reachability cache read by {@link getLocalTranscribeStatus}.
 */
export async function probeLocalTranscribeUrl(
  rawUrl: string,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<boolean> {
  // Concurrent status loads (every composer mounts one) share a single
  // in-flight probe instead of opening a socket each.
  const key = rawUrl.trim()
  const inFlight = urlProbesInFlight.get(key)
  if (inFlight) return inFlight
  const probe = probeLocalTranscribeUrlUncached(rawUrl, timeoutMs).finally(() => {
    if (urlProbesInFlight.get(key) === probe) urlProbesInFlight.delete(key)
  })
  urlProbesInFlight.set(key, probe)
  return probe
}

async function probeLocalTranscribeUrlUncached(
  rawUrl: string,
  timeoutMs: number,
): Promise<boolean> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  } catch {
    return false
  }
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  const ok = await new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (result: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(result)
    }
    const socket = createConnection({ host, port })
    socket.unref()
    const timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref()
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
  recordUrlReachability(rawUrl.trim(), ok)
  return ok
}

/** Normalize a MIME type (stripping parameters such as `;codecs=opus`) and validate it. */
export function parseAudioMimeType(raw: unknown): { mimeType: string; ext: string } {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new BadRequestError('mimeType is required')
  }
  const base = raw.split(';')[0]!.trim().toLowerCase()
  const ext = ALLOWED_AUDIO_MIME_TYPES[base]
  if (!ext) {
    throw new BadRequestError(
      `unsupported audio mimeType "${base}"; supported: ${Object.keys(ALLOWED_AUDIO_MIME_TYPES).join(', ')}`,
    )
  }
  return { mimeType: base, ext }
}

/** Decode and size-check base64 audio bytes. */
export function parseAudioBase64(raw: unknown): Buffer {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new BadRequestError('audioBase64 is required')
  }
  const cleaned = raw.trim()
  const bytes = Buffer.from(cleaned, 'base64')
  if (bytes.length === 0) {
    throw new BadRequestError('audioBase64 decoded to empty audio')
  }
  if (bytes.length > MAX_AUDIO_BYTES) {
    throw new BadRequestError(`audio exceeds maximum size of ${MAX_AUDIO_BYTES} bytes`)
  }
  return bytes
}

/** Minimal quote-aware argv splitter (no shell execution). */
export function splitCommandArgs(command: string): string[] {
  const args: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!
    if (quote) {
      if (ch === quote) {
        quote = null
      } else if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        i += 1
        current += command[i]!
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current)
        current = ''
      }
    } else {
      current += ch
    }
  }
  if (quote) throw new BadRequestError('unterminated quote in LOCAL_TRANSCRIBE_CMD')
  if (current.length > 0) args.push(current)
  return args
}

type ResolvedTranscribeConfig =
  | { backend: 'openai-compatible'; url: string; label: string }
  | { backend: 'cli'; tokens: string[]; label: string }
  | null

function resolveLocalTranscribeConfig(env: NodeJS.ProcessEnv = process.env): ResolvedTranscribeConfig {
  const url = env[LOCAL_TRANSCRIBE_URL_ENV]?.trim()
  if (url) {
    try {
      const parsed = new URL(url)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return {
          backend: 'openai-compatible',
          url,
          label: `Local speech server (${parsed.host})`,
        }
      }
    } catch {
      // Invalid URL treated as unconfigured.
    }
  }
  const cmd = env[LOCAL_TRANSCRIBE_CMD_ENV]?.trim()
  if (cmd) {
    try {
      const tokens = splitCommandArgs(cmd)
      if (tokens.length > 0 && commandBinaryExists(tokens[0]!, env)) {
        return {
          backend: 'cli',
          tokens,
          label: 'Local transcription CLI',
        }
      }
    } catch {
      // Malformed command treated as unavailable.
    }
  }
  return null
}

/**
 * Whether local transcription is ready right now. An HTTP backend is
 * only reported available after a reachability probe says so (#65):
 * an empty or expired cache probes (bounded by the probe timeout and
 * shared across concurrent callers), a fresh cache entry answers
 * directly. A TCP probe proves something is listening, not that it
 * will transcribe — a backend that accepts connections and then
 * fails every request is caught by the failure recording in
 * {@link transcribeAudioLocal}, which marks it down for the cache TTL.
 */
export async function getLocalTranscribeStatus(
  env: NodeJS.ProcessEnv = process.env,
): Promise<TranscribeStatus> {
  const config = resolveLocalTranscribeConfig(env)
  if (!config) return { localAvailable: false, backend: null }
  if (config.backend === 'openai-compatible') {
    const reachable =
      getCachedUrlReachability(config.url) ?? (await probeLocalTranscribeUrl(config.url))
    if (!reachable) {
      return { localAvailable: false, backend: null }
    }
    return {
      localAvailable: true,
      backend: 'openai-compatible',
      label: config.label,
    }
  }
  return {
    localAvailable: true,
    backend: 'cli',
    label: config.label,
  }
}

/* ------------------------------------------------------------------------ */
/* Concurrency budget and child environment (#52)                            */
/* ------------------------------------------------------------------------- */

function positiveInteger(raw: string | undefined, fallback: number): number {
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

/** Resolved concurrency caps; malformed env values fall back to the defaults. */
export function resolveTranscribeConcurrency(env: NodeJS.ProcessEnv = process.env): {
  global: number
  perUser: number
} {
  const global = positiveInteger(
    env[LOCAL_TRANSCRIBE_MAX_CONCURRENT_ENV],
    DEFAULT_TRANSCRIBE_MAX_CONCURRENT,
  )
  // A per-user cap above the global cap could never bind; clamp it so
  // the reported limits are the enforced ones.
  const perUser = Math.min(
    global,
    positiveInteger(
      env[LOCAL_TRANSCRIBE_MAX_CONCURRENT_PER_USER_ENV],
      DEFAULT_TRANSCRIBE_MAX_CONCURRENT_PER_USER,
    ),
  )
  return { global, perUser }
}

let transcriptionsInFlight = 0
const transcriptionsInFlightByUser = new Map<string, number>()

/** In-flight counts, for tests and diagnostics. */
export function transcribeConcurrencyInFlight(): { global: number; users: number } {
  return { global: transcriptionsInFlight, users: transcriptionsInFlightByUser.size }
}

/**
 * Take a concurrency slot or throw 429. The check and the increment
 * happen in one synchronous span, so concurrent requests cannot both
 * see the last slot free. The returned release is idempotent and must
 * run in `finally` — a leaked slot would shrink the budget until
 * restart.
 */
function acquireTranscriptionSlot(userId: string, env: NodeJS.ProcessEnv): () => void {
  const caps = resolveTranscribeConcurrency(env)
  const mine = transcriptionsInFlightByUser.get(userId) ?? 0
  if (mine >= caps.perUser) {
    throw new HttpError(
      429,
      'a transcription is already running for your account; wait for it to finish and try again',
    )
  }
  if (transcriptionsInFlight >= caps.global) {
    throw new HttpError(
      429,
      'the hub is already transcribing as much audio as it can; try again in a moment',
    )
  }
  transcriptionsInFlight += 1
  transcriptionsInFlightByUser.set(userId, mine + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    transcriptionsInFlight = Math.max(0, transcriptionsInFlight - 1)
    const left = (transcriptionsInFlightByUser.get(userId) ?? 1) - 1
    if (left <= 0) transcriptionsInFlightByUser.delete(userId)
    else transcriptionsInFlightByUser.set(userId, left)
  }
}

/**
 * Minimal environment allowlist for the transcription CLI (#52), the
 * same pattern as `buildGitChildEnv` / `buildLocalTerminalEnv`: the
 * binary parses member-supplied audio, so it must never hold the
 * database URL, instance secret, OIDC or provider credentials — or
 * even `LOCAL_TRANSCRIBE_API_KEY`, which belongs to the HTTP backend.
 * What remains is what a local model binary legitimately needs to
 * find itself, its model cache under HOME, and its accelerator.
 */
export function buildTranscribeChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const allow = [
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'LANG',
    'LC_ALL',
    'TMPDIR',
    'TEMP',
    'TMP',
    'XDG_CACHE_HOME',
    'CUDA_VISIBLE_DEVICES',
    'SystemRoot',
    'COMSPEC',
    'USERPROFILE',
    'PATHEXT',
  ]
  const out: NodeJS.ProcessEnv = {}
  for (const key of allow) {
    if (env[key] !== undefined) out[key] = env[key]
  }
  return out
}

function transcribeTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = Number(env[LOCAL_TRANSCRIBE_TIMEOUT_MS_ENV])
  return Number.isInteger(raw) && raw > 0 ? Math.min(raw, 600_000) : TRANSCRIBE_TIMEOUT_MS
}

/**
 * Read a response body under a hard byte cap. Past the cap the body
 * is cancelled and the read fails — unless `truncate` is set, for
 * error details, where the first bytes are the whole point and a
 * huge error page shouldn't become a different failure. The caller's
 * abort signal stays armed throughout, so a stalled body ends at the
 * deadline instead of whenever the backend feels like it.
 */
async function readTranscribeBody(
  response: Response,
  maxBytes: number,
  options: { truncate?: boolean } = {},
): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      bytes += value.byteLength
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined)
        if (!options.truncate) {
          throw new HttpError(
            502,
            `local transcription server returned more than ${maxBytes} bytes; refusing the response`,
          )
        }
        const room = maxBytes - (bytes - value.byteLength)
        if (room > 0) chunks.push(Buffer.from(value.subarray(0, room)))
        break
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString('utf8')
}

export async function transcribeAudioLocal(
  input: {
    bytes: Buffer
    mimeType: string
    ext: string
    language?: string
    /** Account the per-user concurrency cap counts against. */
    userId: string
  },
  env: NodeJS.ProcessEnv = process.env,
): Promise<TranscribeResult> {
  const config = resolveLocalTranscribeConfig(env)
  if (!config) {
    throw new HttpError(
      503,
      'local transcription is not configured on this hub (set LOCAL_TRANSCRIBE_URL or LOCAL_TRANSCRIBE_CMD)',
    )
  }
  const releaseSlot = acquireTranscriptionSlot(input.userId, env)
  try {
    return await transcribeWithConfig(config, input, env)
  } finally {
    releaseSlot()
  }
}

async function transcribeWithConfig(
  config: NonNullable<ResolvedTranscribeConfig>,
  input: { bytes: Buffer; mimeType: string; ext: string; language?: string },
  env: NodeJS.ProcessEnv,
): Promise<TranscribeResult> {

  if (config.backend === 'openai-compatible') {
    const endpoint = config.url
    const model = env[LOCAL_TRANSCRIBE_MODEL_ENV]?.trim() || 'whisper-1'
    const apiKey = env[LOCAL_TRANSCRIBE_API_KEY_ENV]?.trim()
    const form = new FormData()
    const arrayBuffer = input.bytes.buffer.slice(
      input.bytes.byteOffset,
      input.bytes.byteOffset + input.bytes.byteLength,
    ) as ArrayBuffer
    form.append(
      'file',
      new Blob([arrayBuffer], { type: input.mimeType }),
      `dictation.${input.ext}`,
    )
    form.append('model', model)
    if (input.language) form.append('language', input.language)

    const headers: Record<string, string> = {}
    if (apiKey) headers.authorization = `Bearer ${apiKey}`

    const timeoutMs = transcribeTimeoutMs(env)
    const controller = new AbortController()
    const readBody = async (response: Response): Promise<string> => {
      try {
        return await readTranscribeBody(response, MAX_TRANSCRIBE_RESPONSE_BYTES)
      } catch (err) {
        recordUrlReachability(endpoint, false)
        if (controller.signal.aborted) {
          throw new HttpError(
            502,
            `local transcription server stalled mid-response and was cut off after ${timeoutMs}ms`,
          )
        }
        throw err
      }
    }
    // Armed for the whole exchange and cleared only in the finally
    // below, after the body is read. Clearing it when headers arrived
    // is what let a mid-body stall leak a concurrency slot forever.
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      let response: Response
      try {
        response = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: form,
          redirect: 'error',
          signal: controller.signal,
        })
      } catch (err) {
        recordUrlReachability(endpoint, false)
        throw new HttpError(
          502,
          controller.signal.aborted
            ? `local transcription server did not answer within ${timeoutMs}ms`
            : `local transcription server unreachable: ${err instanceof Error ? err.message : String(err)}`,
        )
      }

      if (!response.ok) {
        // A listening server that refuses the work is not "available"
        // (#65): record it down for the cache TTL, after which status
        // probes again.
        recordUrlReachability(endpoint, false)
        const detail = (await readTranscribeBody(response, 4096, { truncate: true }).catch(() => '')).slice(0, 200)
        throw new HttpError(
          502,
          `local transcription server returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
        )
      }

      const contentType = response.headers.get('content-type') ?? ''
      let text = ''
      if (contentType.includes('application/json')) {
        const raw = await readBody(response)
        let payload: unknown
        try {
          payload = JSON.parse(raw) as unknown
        } catch {
          recordUrlReachability(endpoint, false)
          throw new HttpError(502, 'local transcription server returned invalid JSON')
        }
        if (
          !payload ||
          typeof payload !== 'object' ||
          typeof (payload as { text?: unknown }).text !== 'string'
        ) {
          recordUrlReachability(endpoint, false)
          throw new HttpError(
            502,
            'local transcription server returned an unexpected response (missing text field)',
          )
        }
        text = (payload as { text: string }).text.trim()
      } else {
        text = (await readBody(response)).trim()
      }
      // Only a well-formed answer proves the backend works. Empty text
      // counts: the server transcribed and heard nothing, and the
      // composer offers the browser fallback for that case (#65).
      recordUrlReachability(endpoint, true)
      return { text, backend: 'openai-compatible' }
    } finally {
      clearTimeout(timer)
    }
  }

  // CLI backend: write audio to a mode-0600 temp file, invoke binary directly
  // (no shell), always clean up the temp directory.
  const tokens = config.tokens
  const dir = await mkdtemp(join(tmpdir(), 'overseeker-dictate-'))
  const audioPath = join(dir, `audio.${input.ext}`)
  try {
    await writeFile(audioPath, input.bytes, { mode: 0o600 })
    const bin = tokens[0]!
    let substituted = false
    const args = tokens.slice(1).map((arg) => {
      if (arg.includes('{file}')) {
        substituted = true
        return arg.replaceAll('{file}', audioPath)
      }
      return arg
    })
    if (!substituted) args.push(audioPath)
    const { stdout } = await execFileAsync(bin, args, {
      timeout: transcribeTimeoutMs(env),
      maxBuffer: MAX_TRANSCRIBE_RESPONSE_BYTES,
      env: buildTranscribeChildEnv(env),
    })
    return { text: stdout.trim(), backend: 'cli' }
  } catch (err) {
    throw new HttpError(
      502,
      `local transcription command failed: ${err instanceof Error ? err.message : String(err)}`,
    )
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/* ------------------------------------------------------------------------- */
/* Optional self-hosted TTS proxy for hands-free voice mode                  */
/* ------------------------------------------------------------------------- */

export const OVERSEEKER_TTS_BASE_URL_ENV = 'OVERSEEKER_TTS_BASE_URL'
export const OVERSEEKER_TTS_API_KEY_ENV = 'OVERSEEKER_TTS_API_KEY'
export const OVERSEEKER_TTS_MODEL_ENV = 'OVERSEEKER_TTS_MODEL'
export const OVERSEEKER_TTS_VOICE_ENV = 'OVERSEEKER_TTS_VOICE'
export const OVERSEEKER_TTS_TIMEOUT_MS_ENV = 'OVERSEEKER_TTS_TIMEOUT_MS'

export const MAX_TTS_TEXT_LENGTH = 4_000
export const MAX_TTS_VOICE_LENGTH = 64
export const MAX_TTS_AUDIO_BYTES = 10 * 1024 * 1024 // 10 MiB
export const DEFAULT_TTS_MODEL = 'tts-1'
export const DEFAULT_TTS_VOICE = 'alloy'
const DEFAULT_TTS_TIMEOUT_MS = 30_000
const MAX_TTS_TIMEOUT_MS = 60_000

const TTS_VOICE_RE = /^[A-Za-z0-9_-]{1,64}$/
const AUDIO_CONTENT_TYPE_RE = /^audio\/[a-z0-9.+-]+$/i

/** Validate TTS input text: non-empty trimmed string bounded to {@link MAX_TTS_TEXT_LENGTH}. */
export function parseTtsText(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new BadRequestError('text must be a non-empty string')
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    throw new BadRequestError('text must not be empty')
  }
  if (trimmed.length > MAX_TTS_TEXT_LENGTH) {
    throw new BadRequestError(`text must be ${MAX_TTS_TEXT_LENGTH} characters or fewer`)
  }
  return trimmed
}

/** Validate optional TTS voice identifier (strictly `[A-Za-z0-9_-]{1,64}`). */
export function parseTtsVoice(raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || !TTS_VOICE_RE.test(raw)) {
    throw new BadRequestError(
      `voice must be 1..${MAX_TTS_VOICE_LENGTH} alphanumeric, dash, or underscore characters`,
    )
  }
  return raw
}

function buildTtsSpeechEndpoint(rawBaseUrl: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(rawBaseUrl.trim())
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '')
  parsed.pathname = cleanPath.endsWith('/audio/speech') ? cleanPath : `${cleanPath}/audio/speech`
  parsed.hash = ''
  return parsed.toString()
}

function resolveDefaultTtsVoice(env: NodeJS.ProcessEnv): string {
  const configured = env[OVERSEEKER_TTS_VOICE_ENV]?.trim()
  return configured && TTS_VOICE_RE.test(configured) ? configured : DEFAULT_TTS_VOICE
}

function resolveTtsTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = Number(env[OVERSEEKER_TTS_TIMEOUT_MS_ENV])
  return Number.isInteger(raw) && raw > 0 ? Math.min(raw, MAX_TTS_TIMEOUT_MS) : DEFAULT_TTS_TIMEOUT_MS
}

function normalizeAudioContentType(rawHeader: string | string[] | null | undefined): string | null {
  const first = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader
  if (typeof first !== 'string') return null
  const base = first.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return AUDIO_CONTENT_TYPE_RE.test(base) ? base : null
}

/**
 * Report whether server-side OpenAI-compatible TTS synthesis is configured and
 * passes static URL/SSRF validation. Never exposes upstream URLs or API keys.
 */
export async function getVoiceCapabilities(
  env: NodeJS.ProcessEnv = process.env,
): Promise<VoiceCapabilities> {
  const rawBaseUrl = env[OVERSEEKER_TTS_BASE_URL_ENV]?.trim()
  if (!rawBaseUrl) return { serverTtsAvailable: false }
  const endpoint = buildTtsSpeechEndpoint(rawBaseUrl)
  if (!endpoint) return { serverTtsAvailable: false }
  try {
    await validateOutboundUrl(endpoint, {
      policy: 'device',
      resolveDns: false,
      label: OVERSEEKER_TTS_BASE_URL_ENV,
    })
  } catch {
    return { serverTtsAvailable: false }
  }
  return {
    serverTtsAvailable: true,
    defaultVoice: resolveDefaultTtsVoice(env),
  }
}

/**
 * Proxy text-to-speech synthesis to `${OVERSEEKER_TTS_BASE_URL}/audio/speech`
 * through IP-pinned `ssrfSafeFetch` (`policy: 'device'`), enforcing `audio/*`
 * responses and a 10 MiB hard cap without ever leaking upstream keys or raw
 * internal errors.
 */
export async function synthesizeSpeechServer(
  input: { text: string; voice?: string },
  options: { env?: NodeJS.ProcessEnv; lookup?: DnsLookupFn } = {},
): Promise<{ audio: Buffer; contentType: string }> {
  const env = options.env ?? process.env
  const rawBaseUrl = env[OVERSEEKER_TTS_BASE_URL_ENV]?.trim()
  if (!rawBaseUrl) {
    throw new HttpError(503, 'server text-to-speech is not configured on this hub')
  }
  const endpoint = buildTtsSpeechEndpoint(rawBaseUrl)
  if (!endpoint) {
    throw new HttpError(502, 'speech synthesis endpoint is not a valid http(s) URL')
  }

  const model = env[OVERSEEKER_TTS_MODEL_ENV]?.trim() || DEFAULT_TTS_MODEL
  const voice = input.voice ?? resolveDefaultTtsVoice(env)
  const apiKey = env[OVERSEEKER_TTS_API_KEY_ENV]?.trim()
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'audio/*',
  }
  if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`
  }

  let response: Response
  try {
    response = await ssrfSafeFetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        input: input.text,
        voice,
        response_format: 'mp3',
      }),
      policy: 'device',
      timeoutMs: resolveTtsTimeoutMs(env),
      label: OVERSEEKER_TTS_BASE_URL_ENV,
      ...(options.lookup ? { lookup: options.lookup } : {}),
      maxResponseBytes: ({ status, headers: resHeaders }) => {
        if (status < 200 || status >= 300) return 'discard'
        if (!normalizeAudioContentType(resHeaders['content-type'])) return 'discard'
        return MAX_TTS_AUDIO_BYTES
      },
    })
  } catch (err) {
    if (err instanceof SsrfResponseTooLargeError) {
      throw new HttpError(502, 'speech synthesis response exceeded maximum audio size')
    }
    if (err instanceof SsrfRedirectError || err instanceof SsrfBlockedError) {
      throw new HttpError(502, 'speech synthesis endpoint is blocked or unreachable')
    }
    throw new HttpError(502, 'speech synthesis service is unreachable')
  }

  if (!response.ok) {
    throw new HttpError(502, 'speech synthesis service returned an error')
  }
  const contentType = normalizeAudioContentType(response.headers.get('content-type'))
  if (!contentType) {
    throw new HttpError(502, 'speech synthesis service returned an invalid content type')
  }
  const audio = Buffer.from(await response.arrayBuffer())
  if (audio.length === 0) {
    throw new HttpError(502, 'speech synthesis service returned empty audio')
  }
  if (audio.length > MAX_TTS_AUDIO_BYTES) {
    throw new HttpError(502, 'speech synthesis response exceeded maximum audio size')
  }
  return { audio, contentType }
}
