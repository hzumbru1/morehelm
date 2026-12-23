/**
 * Hardened `--network=none` sandboxed parametric CAD runner.
 *
 * Executes parametric `build123d` scripts and converts imported `.step`,
 * `.stp`, `.stl`, `.3mf`, and `.glb` models exclusively inside a locked-down
 * container (`--network=none`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`,
 * `--read-only`, tmpfs `/tmp`, memory/CPU/PID caps, non-root UID 1000, and a
 * hard kill timeout). Bare host `python3` is never executed.
 *
 * All host container invocations go through an injectable {@link CadCommandRunner}
 * compatible with `openchamber-provisioner.ts`'s {@link CommandRunner}, so full
 * unit tests run hermetically without Docker installed.
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { CommandOutcome, CommandRunner } from './openchamber-provisioner.js'
import { HttpError } from './tenancy.js'

/** Environment variable overriding the CAD runner container image. */
export const CAD_RUNNER_IMAGE_ENV = 'OVERSEEKER_CAD_RUNNER_IMAGE'

/** Default published multi-arch CAD runner container image. */
export const DEFAULT_CAD_RUNNER_IMAGE = 'ghcr.io/hzumbru1/overseeker-cad-runner:latest'

/** Maximum size for any single CAD input or exported binary blob (25 MiB). */
export const MAX_CAD_BLOB_BYTES = 25 * 1024 * 1024

/** Maximum length for a parametric `build123d` Python script. */
export const MAX_CAD_SCRIPT_CHARS = 200_000

/** Hard execution timeout per CAD container invocation (60 seconds). */
export const DEFAULT_CAD_TIMEOUT_MS = 60_000

/** Default resource limits for the CAD sandbox container. */
export const DEFAULT_CAD_MEMORY_LIMIT = '2g'
export const DEFAULT_CAD_PIDS_LIMIT = 64
export const DEFAULT_CAD_CPUS = '2'

/** Safety ceilings for binary format validation. */
const MAX_STL_TRIANGLES = 2_000_000
const MAX_3MF_ZIP_ENTRIES = 2_000
const MAX_3MF_UNCOMPRESSED_BYTES = 100 * 1024 * 1024
const MAX_META_JSON_BYTES = 1 * 1024 * 1024
const MAX_PARAMS_COUNT = 200
const MAX_STDERR_CHARS = 4_096

const ALLOWED_CAD_EXTENSIONS = new Set(['.step', '.stp', '.stl', '.3mf', '.glb'])
const ALLOWED_RUNTIME_BASENAMES = new Set(['docker', 'podman', 'nerdctl', 'finch'])
const PARAM_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/
const MEMORY_LIMIT_RE = /^\d+[bkmg]?$/i
const CPUS_RE = /^\d+(?:\.\d+)?$/
const CONTAINER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/

/** Supported CAD binary/text artifact formats. */
export type CadBinaryFormat = 'glb' | 'step' | 'stl' | '3mf'

/** 3D axis-aligned bounding box dimensions in millimeters. */
export interface CadBoundsMm {
  x: number
  y: number
  z: number
}

/** Named part/solid metadata produced by the CAD runner. */
export interface CadModelPart {
  id: string
  name: string
  boundsMm?: CadBoundsMm
}

/** Result of a sandboxed parametric CAD build or model conversion. */
export interface CadRunOutput {
  glb: Buffer
  step?: Buffer
  stl?: Buffer
  threemf?: Buffer
  boundsMm?: CadBoundsMm
  parts: CadModelPart[]
  triangleCount?: number
  stderr?: string
}

/** Outcome returned by {@link CadCommandRunner} (compatible with {@link CommandOutcome}). */
export interface CadCommandOutcome extends CommandOutcome {
  timedOut?: boolean
}

/**
 * Injectable host command runner compatible with `openchamber-provisioner.ts`'s
 * {@link CommandRunner}.
 */
export type CadCommandRunner = (
  command: string,
  args: readonly string[],
) => Promise<CadCommandOutcome>

/** Structured error codes thrown by {@link CadRunnerError}. */
export type CadRunnerErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_FORMAT'
  | 'PAYLOAD_TOO_LARGE'
  | 'TIMEOUT'
  | 'RUNTIME_UNAVAILABLE'
  | 'EXECUTION_FAILED'
  | 'INVALID_OUTPUT'

/** Structured HTTP-aware error returned by the CAD runner without host path leaks. */
export class CadRunnerError extends HttpError {
  readonly code: CadRunnerErrorCode
  readonly exitCode?: number
  readonly stderr?: string

  constructor(
    code: CadRunnerErrorCode,
    message: string,
    opts?: { statusCode?: number; exitCode?: number; stderr?: string },
  ) {
    const defaultStatus =
      code === 'INVALID_INPUT' || code === 'INVALID_FORMAT'
        ? 400
        : code === 'PAYLOAD_TOO_LARGE'
          ? 413
          : code === 'TIMEOUT'
            ? 504
            : code === 'RUNTIME_UNAVAILABLE'
              ? 503
              : 502
    super(opts?.statusCode ?? defaultStatus, message)
    this.name = 'CadRunnerError'
    this.code = code
    if (opts?.exitCode !== undefined) this.exitCode = opts.exitCode
    if (opts?.stderr !== undefined) this.stderr = opts.stderr
  }
}

/** Options for {@link buildCadContainerArgs}. */
export interface BuildCadContainerArgsOptions {
  image: string
  workDir: string
  command: 'build' | 'convert'
  inputFilename?: string
  memoryLimit?: string
  pidsLimit?: number
  cpus?: string
  containerName?: string
}

/** Options for {@link createCadRunner}. */
export interface CreateCadRunnerOptions {
  commandRunner?: CadCommandRunner
  runtimeBinary?: string
  image?: string
  timeoutMs?: number
}

/** Sandboxed CAD execution and conversion service. */
export interface CadRunner {
  runBuild123d(input: {
    script: string
    parameters?: Record<string, number>
  }): Promise<CadRunOutput>
  convertModel(input: { filename: string; data: Buffer }): Promise<CadRunOutput>
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

/**
 * Strip host temp directories, workspace paths, and home directory paths from
 * container errors/stderr so host filesystem details are never leaked.
 */
export function redactHostPaths(
  text: string,
  workDir?: string,
  resolvedWorkDir?: string,
): string {
  if (!text) return ''
  let out = text

  const replacements: Array<[string, string]> = []
  if (resolvedWorkDir && resolvedWorkDir !== workDir) {
    replacements.push([resolvedWorkDir, '/work'])
  }
  if (workDir) {
    replacements.push([workDir, '/work'])
  }

  const hostTmp = tmpdir()
  if (hostTmp && hostTmp !== '/tmp' && hostTmp.length > 4) {
    replacements.push([hostTmp, '<host-tmp>'])
  }

  const cwd = process.cwd()
  if (cwd && cwd.length > 4) {
    replacements.push([cwd, '<host-cwd>'])
  }

  // Replace longest paths first so nested paths don't partially match.
  replacements.sort((a, b) => b[0].length - a[0].length)
  for (const [needle, replacement] of replacements) {
    if (needle.length > 0) {
      out = out.split(needle).join(replacement)
    }
  }

  // Generic patterns for host temp/home paths (macOS, Linux, Windows).
  out = out
    .replace(/\/private\/var\/folders\/[^\s:'"`)\]]+/g, '<redacted-path>')
    .replace(/\/var\/folders\/[^\s:'"`)\]]+/g, '<redacted-path>')
    .replace(/\/tmp\/overseeker-cad-[A-Za-z0-9._-]+/g, '/work')
    .replace(/\/Users\/[^/\s:'"`)\]]+(?:\/[^\s:'"`)\]]*)?/g, '<redacted-path>')
    .replace(/\/home\/[^/\s:'"`)\]]+(?:\/[^\s:'"`)\]]*)?/g, '<redacted-path>')
    .replace(/[A-Za-z]:\\(?:Users|Temp|Windows)\\[^\s:'"`)\]]+/gi, '<redacted-path>')

  if (out.length > MAX_STDERR_CHARS) {
    out = `${out.slice(0, MAX_STDERR_CHARS)}…[truncated]`
  }
  return out
}

/**
 * Sanitize an arbitrary host/device path (POSIX or Windows) into a safe
 * container basename with an allowed CAD extension.
 *
 * Strips directory components across both `/` and `\`, rejects ASCII control
 * characters and unsupported extensions, preserves safe spaces and characters
 * in the basename, and prevents flag injection (leading `-`).
 */
export function sanitizeCadInputFilename(raw: string): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new CadRunnerError('INVALID_INPUT', 'CAD input filename must be a non-empty string')
  }
  if (hasControlChars(raw)) {
    throw new CadRunnerError('INVALID_INPUT', 'CAD input filename contains forbidden control characters')
  }

  const segments = raw.split(/[\\/]/)
  const rawBase = segments[segments.length - 1]
  if (!rawBase || rawBase === '.' || rawBase === '..') {
    throw new CadRunnerError('INVALID_INPUT', 'CAD input filename is missing a valid filename')
  }

  const dotIdx = rawBase.lastIndexOf('.')
  if (dotIdx <= 0) {
    throw new CadRunnerError('INVALID_FORMAT', 'CAD input filename must include a supported file extension')
  }

  const rawStem = rawBase.slice(0, dotIdx)
  const ext = rawBase.slice(dotIdx).toLowerCase()
  if (!ALLOWED_CAD_EXTENSIONS.has(ext)) {
    throw new CadRunnerError(
      'INVALID_FORMAT',
      `Unsupported CAD file extension "${ext}"; allowed: .step, .stp, .stl, .3mf, .glb`,
    )
  }

  // Keep alphanumerics, spaces, dots, underscores, hyphens, and parentheses;
  // replace shell/special punctuation with '_', collapse whitespace/dots, and
  // strip leading hyphens/dots so argv cannot be parsed as a CLI option.
  let safeStem = rawStem
    .replace(/[^A-Za-z0-9 ._()\-]/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[-.\s]+/, '')
    .replace(/[\s.]+$/, '')

  if (safeStem.length === 0) {
    safeStem = 'model'
  }
  if (safeStem.length > 120) {
    safeStem = safeStem.slice(0, 120).trimEnd() || 'model'
  }

  return `${safeStem}${ext}`
}

function extensionToFormat(filename: string): CadBinaryFormat {
  const lower = filename.toLowerCase()
  if (lower.endsWith('.glb')) return 'glb'
  if (lower.endsWith('.step') || lower.endsWith('.stp')) return 'step'
  if (lower.endsWith('.stl')) return 'stl'
  if (lower.endsWith('.3mf')) return '3mf'
  throw new CadRunnerError('INVALID_FORMAT', 'Unsupported CAD file extension')
}

function validate3mfZipStructure(data: Buffer): void {
  // Check local file header (PK\x03\x04) bounds if full 30-byte header is present.
  if (data.length >= 30) {
    const compressedSize = data.readUInt32LE(18)
    const uncompressedSize = data.readUInt32LE(22)
    const nameLen = data.readUInt16LE(26)
    const extraLen = data.readUInt16LE(28)

    if (uncompressedSize !== 0xffffffff && uncompressedSize > MAX_3MF_UNCOMPRESSED_BYTES) {
      throw new CadRunnerError(
        'PAYLOAD_TOO_LARGE',
        '3MF archive declared uncompressed size exceeds safety limit',
      )
    }
    if (compressedSize !== 0xffffffff) {
      const entryEnd = 30 + nameLen + extraLen + compressedSize
      if (entryEnd > data.length) {
        throw new CadRunnerError('INVALID_FORMAT', '3MF archive has corrupted or truncated entry length')
      }
    }
  }

  // Search backwards for End of Central Directory (PK\x05\x06) within the max ZIP comment window.
  const searchStart = Math.max(0, data.length - 65_557)
  let eocdOffset = -1
  for (let i = data.length - 22; i >= searchStart; i -= 1) {
    if (
      data[i] === 0x50 &&
      data[i + 1] === 0x4b &&
      data[i + 2] === 0x05 &&
      data[i + 3] === 0x06
    ) {
      eocdOffset = i
      break
    }
  }

  if (eocdOffset === -1) return

  const totalEntries = data.readUInt16LE(eocdOffset + 10)
  const cdSize = data.readUInt32LE(eocdOffset + 12)
  const cdOffset = data.readUInt32LE(eocdOffset + 16)

  if (totalEntries > MAX_3MF_ZIP_ENTRIES) {
    throw new CadRunnerError(
      'INVALID_FORMAT',
      `3MF archive exceeds maximum entry count (${MAX_3MF_ZIP_ENTRIES})`,
    )
  }

  if (cdOffset + cdSize > data.length || cdOffset > eocdOffset) {
    throw new CadRunnerError('INVALID_FORMAT', '3MF archive has corrupted central directory bounds')
  }

  let cursor = cdOffset
  const cdEnd = cdOffset + cdSize
  let seenEntries = 0
  let totalUncompressed = 0

  while (cursor + 46 <= cdEnd) {
    if (
      data[cursor] !== 0x50 ||
      data[cursor + 1] !== 0x4b ||
      data[cursor + 2] !== 0x01 ||
      data[cursor + 3] !== 0x02
    ) {
      throw new CadRunnerError('INVALID_FORMAT', '3MF archive has invalid central directory header')
    }

    const compressedSize = data.readUInt32LE(cursor + 20)
    const uncompressedSize = data.readUInt32LE(cursor + 24)
    const nameLen = data.readUInt16LE(cursor + 28)
    const extraLen = data.readUInt16LE(cursor + 30)
    const commentLen = data.readUInt16LE(cursor + 32)
    const localHeaderOffset = data.readUInt32LE(cursor + 42)

    const nextCursor = cursor + 46 + nameLen + extraLen + commentLen
    if (nextCursor > cdEnd) {
      throw new CadRunnerError('INVALID_FORMAT', '3MF archive central directory entry is truncated')
    }

    const entryName = data.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8')
    if (
      entryName.startsWith('/') ||
      entryName.startsWith('\\') ||
      entryName.split(/[\\/]/).includes('..')
    ) {
      throw new CadRunnerError('INVALID_FORMAT', '3MF archive contains unsafe zip-slip entry path')
    }

    if (uncompressedSize === 0xffffffff) {
      throw new CadRunnerError('PAYLOAD_TOO_LARGE', '3MF archive uses unsupported ZIP64 oversized entry')
    }

    totalUncompressed += uncompressedSize
    if (totalUncompressed > MAX_3MF_UNCOMPRESSED_BYTES) {
      throw new CadRunnerError(
        'PAYLOAD_TOO_LARGE',
        '3MF archive total uncompressed size exceeds safety limit',
      )
    }

    if (compressedSize !== 0xffffffff && localHeaderOffset + compressedSize > data.length) {
      throw new CadRunnerError('INVALID_FORMAT', '3MF archive entry points past end of file')
    }

    seenEntries += 1
    if (seenEntries > MAX_3MF_ZIP_ENTRIES) {
      throw new CadRunnerError(
        'INVALID_FORMAT',
        `3MF archive exceeds maximum entry count (${MAX_3MF_ZIP_ENTRIES})`,
      )
    }
    cursor = nextCursor
  }
}

function isValidAsciiStl(data: Buffer): boolean {
  // ASCII STL must not contain NUL bytes.
  if (data.indexOf(0) !== -1) return false

  const headLen = Math.min(data.length, 512)
  for (let i = 0; i < headLen; i += 1) {
    const b = data[i]!
    // Reject non-whitespace ASCII control bytes in header.
    if (b < 0x09 || (b > 0x0d && b < 0x20) || b === 0x7f) return false
  }

  const head = data.subarray(0, headLen).toString('latin1')
  return /^\s*solid(?:\s|$)/i.test(head)
}

/**
 * Validate CAD binary/text payload size and format magic header.
 * Throws {@link CadRunnerError} on empty, oversized, spoofed, or corrupt payloads.
 */
export function validateCadBinaryMagic(format: CadBinaryFormat, data: Buffer): void {
  if (!Buffer.isBuffer(data) || data.length === 0) {
    throw new CadRunnerError('INVALID_FORMAT', `Empty ${format.toUpperCase()} payload`)
  }
  if (data.length > MAX_CAD_BLOB_BYTES) {
    throw new CadRunnerError(
      'PAYLOAD_TOO_LARGE',
      `${format.toUpperCase()} payload exceeds ${MAX_CAD_BLOB_BYTES} byte limit`,
    )
  }

  switch (format) {
    case 'glb': {
      if (
        data.length < 12 ||
        data[0] !== 0x67 ||
        data[1] !== 0x6c ||
        data[2] !== 0x54 ||
        data[3] !== 0x46
      ) {
        throw new CadRunnerError(
          'INVALID_FORMAT',
          'Invalid GLB payload: expected 4-byte "glTF" header and minimum length of 12 bytes',
        )
      }
      const declaredLength = data.readUInt32LE(8)
      if (declaredLength > MAX_CAD_BLOB_BYTES) {
        throw new CadRunnerError(
          'PAYLOAD_TOO_LARGE',
          'GLB header declares length exceeding maximum blob size',
        )
      }
      return
    }

    case 'step': {
      const head = data.subarray(0, Math.min(data.length, 512)).toString('latin1')
      if (!head.includes('ISO-10303-21;')) {
        throw new CadRunnerError(
          'INVALID_FORMAT',
          'Invalid STEP payload: missing "ISO-10303-21;" header within first 512 bytes',
        )
      }
      return
    }

    case '3mf': {
      if (
        data.length < 4 ||
        data[0] !== 0x50 ||
        data[1] !== 0x4b ||
        data[2] !== 0x03 ||
        data[3] !== 0x04
      ) {
        throw new CadRunnerError(
          'INVALID_FORMAT',
          'Invalid 3MF payload: missing ZIP local header (PK\\x03\\x04)',
        )
      }
      validate3mfZipStructure(data)
      return
    }

    case 'stl': {
      // Binary STL: 80-byte header + uint32LE triangle count + triCount * 50 bytes.
      if (data.length >= 84) {
        const triCount = data.readUInt32LE(80)
        if (
          triCount >= 1 &&
          triCount <= MAX_STL_TRIANGLES &&
          84 + triCount * 50 === data.length
        ) {
          return
        }
      }
      if (isValidAsciiStl(data)) {
        return
      }
      throw new CadRunnerError(
        'INVALID_FORMAT',
        'Invalid STL payload: expected ASCII STL starting with "solid" or valid binary STL',
      )
    }
  }
}

/**
 * Construct hardened container runtime argv (`docker run ...`) for CAD execution.
 */
export function buildCadContainerArgs(opts: BuildCadContainerArgsOptions): string[] {
  const image = opts.image?.trim() ?? ''
  if (!image || hasControlChars(image) || /\s/.test(image) || image.startsWith('-')) {
    throw new CadRunnerError('INVALID_INPUT', 'Invalid CAD runner container image reference')
  }

  const workDir = opts.workDir ?? ''
  if (!workDir || hasControlChars(workDir)) {
    throw new CadRunnerError('INVALID_INPUT', 'Invalid CAD runner work directory')
  }

  const memoryLimit = (opts.memoryLimit ?? DEFAULT_CAD_MEMORY_LIMIT).trim()
  if (!MEMORY_LIMIT_RE.test(memoryLimit)) {
    throw new CadRunnerError('INVALID_INPUT', `Invalid memory limit: ${memoryLimit}`)
  }

  const pidsLimit = opts.pidsLimit ?? DEFAULT_CAD_PIDS_LIMIT
  if (!Number.isInteger(pidsLimit) || pidsLimit < 1 || pidsLimit > 4096) {
    throw new CadRunnerError('INVALID_INPUT', `Invalid pids limit: ${pidsLimit}`)
  }

  const cpus = (opts.cpus ?? DEFAULT_CAD_CPUS).trim()
  if (!CPUS_RE.test(cpus) || Number(cpus) <= 0) {
    throw new CadRunnerError('INVALID_INPUT', `Invalid CPU limit: ${cpus}`)
  }

  const args: string[] = [
    'run',
    '--rm',
  ]

  if (opts.containerName) {
    if (!CONTAINER_NAME_RE.test(opts.containerName)) {
      throw new CadRunnerError('INVALID_INPUT', 'Invalid CAD container name')
    }
    args.push('--name', opts.containerName)
  }

  args.push(
    '--network=none',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,size=256m',
    '--pids-limit',
    String(pidsLimit),
    '--memory',
    memoryLimit,
    '--cpus',
    cpus,
    '--user',
    '1000:1000',
    '-v',
    `${workDir}:/work:rw`,
    image,
    opts.command,
  )

  if (opts.command === 'convert') {
    if (!opts.inputFilename) {
      throw new CadRunnerError('INVALID_INPUT', 'inputFilename is required for convert command')
    }
    args.push(sanitizeCadInputFilename(opts.inputFilename))
  }

  return args
}

function validateRuntimeBinary(raw?: string): string {
  const bin = raw?.trim() || 'docker'
  if (hasControlChars(bin) || /\s/.test(bin) || bin.startsWith('-')) {
    throw new CadRunnerError('INVALID_INPUT', 'Invalid container runtime binary')
  }
  const base = basename(bin).toLowerCase().replace(/\.exe$/, '')
  if (!ALLOWED_RUNTIME_BASENAMES.has(base)) {
    throw new CadRunnerError(
      'INVALID_INPUT',
      `Unsupported container runtime "${base}"; bare host interpreters are forbidden (allowed: docker, podman, nerdctl, finch)`,
    )
  }
  return bin
}

const RESERVED_PARAM_KEYS = new Set(['constructor', 'prototype', '__proto__'])

function validateParameters(raw?: Record<string, number>): Record<string, number> {
  if (raw === undefined) return {}
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new CadRunnerError('INVALID_INPUT', 'parameters must be a key-value map of finite numbers')
  }
  const entries = Object.entries(raw)
  if (entries.length > MAX_PARAMS_COUNT) {
    throw new CadRunnerError('INVALID_INPUT', `Too many parameters (max ${MAX_PARAMS_COUNT})`)
  }
  const clean: Record<string, number> = Object.create(null) as Record<string, number>
  for (const [key, value] of entries) {
    if (!PARAM_KEY_RE.test(key) || RESERVED_PARAM_KEYS.has(key)) {
      throw new CadRunnerError('INVALID_INPUT', `Invalid parameter name "${key}"`)
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new CadRunnerError('INVALID_INPUT', `Parameter "${key}" must be a finite number`)
    }
    clean[key] = value
  }
  return clean
}

/**
 * Default `execFile`-backed container command runner with hard kill timeout.
 * Never invokes a shell (`execFile` only) and reaps timed-out named containers.
 */
export function createCadCommandRunner(
  timeoutMs: number = DEFAULT_CAD_TIMEOUT_MS,
): CadCommandRunner {
  const execFileAsync = promisify(execFile)
  return async (command, args) => {
    try {
      const { stdout, stderr } = await execFileAsync(command, [...args], {
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      })
      return { code: 0, stdout, stderr }
    } catch (err) {
      const failure = err as {
        code?: unknown
        killed?: unknown
        signal?: unknown
        stdout?: unknown
        stderr?: unknown
        message?: unknown
      }

      const timedOut =
        failure.code === 'ETIMEDOUT' ||
        (failure.killed === true && (failure.signal === 'SIGKILL' || failure.signal === 'SIGTERM'))

      if (timedOut) {
        const nameIdx = args.indexOf('--name')
        const containerName = nameIdx >= 0 ? args[nameIdx + 1] : undefined
        if (containerName && CONTAINER_NAME_RE.test(containerName)) {
          try {
            await execFileAsync(command, ['rm', '-f', containerName], {
              timeout: 5_000,
              windowsHide: true,
            })
          } catch {
            // Best-effort reap of timed-out container.
          }
        }
      }

      let code = 1
      if (timedOut) code = 124
      else if (typeof failure.code === 'number') code = failure.code
      else if (failure.code === 'ENOENT') code = 127

      const stdout = typeof failure.stdout === 'string' ? failure.stdout : ''
      const stderr =
        typeof failure.stderr === 'string' && failure.stderr.length > 0
          ? failure.stderr
          : typeof failure.message === 'string'
            ? failure.message
            : ''
      return { code, stdout, stderr, timedOut }
    }
  }
}

async function readBoundedOutputFile(
  outDir: string,
  filename: string,
  maxBytes: number,
  required: boolean,
): Promise<Buffer | undefined> {
  const fullPath = resolve(outDir, filename)
  const resolvedOut = resolve(outDir)
  if (!fullPath.startsWith(`${resolvedOut}/`) && !fullPath.startsWith(`${resolvedOut}\\`)) {
    throw new CadRunnerError('INVALID_OUTPUT', `Refusing to read output outside sandbox: ${filename}`)
  }

  let st
  try {
    st = await lstat(fullPath)
  } catch (err) {
    const code = (err as { code?: string }).code
    if (code === 'ENOENT' && !required) return undefined
    throw new CadRunnerError('INVALID_OUTPUT', `Missing required CAD output file: ${filename}`)
  }

  // Never follow symlinks created inside the bind-mounted container directory!
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new CadRunnerError(
      'INVALID_OUTPUT',
      `CAD output "${filename}" must be a regular file (symlinks are forbidden)`,
    )
  }

  if (st.size === 0) {
    throw new CadRunnerError('INVALID_OUTPUT', `CAD output "${filename}" is empty`)
  }
  if (st.size > maxBytes) {
    throw new CadRunnerError(
      'PAYLOAD_TOO_LARGE',
      `CAD output "${filename}" (${st.size} bytes) exceeds ${maxBytes} byte limit`,
    )
  }

  return readFile(fullPath)
}

function parseBoundsMm(raw: unknown): CadBoundsMm | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const obj = raw as Record<string, unknown>
  if (
    typeof obj.x !== 'number' ||
    !Number.isFinite(obj.x) ||
    typeof obj.y !== 'number' ||
    !Number.isFinite(obj.y) ||
    typeof obj.z !== 'number' ||
    !Number.isFinite(obj.z)
  ) {
    return undefined
  }
  return { x: obj.x, y: obj.y, z: obj.z }
}

function parseMetaJson(buf: Buffer | undefined): {
  boundsMm?: CadBoundsMm
  parts: CadModelPart[]
  triangleCount?: number
} {
  if (!buf) return { parts: [] }

  let parsed: unknown
  try {
    parsed = JSON.parse(buf.toString('utf8'))
  } catch {
    throw new CadRunnerError('INVALID_OUTPUT', 'CAD runner produced malformed meta.json')
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw new CadRunnerError('INVALID_OUTPUT', 'CAD runner meta.json must be a JSON object')
  }

  const record = parsed as Record<string, unknown>
  const boundsMm = parseBoundsMm(record.boundsMm)

  const parts: CadModelPart[] = []
  if (Array.isArray(record.parts)) {
    for (const item of record.parts) {
      if (typeof item !== 'object' || item === null) continue
      const p = item as Record<string, unknown>
      if (typeof p.id !== 'string' || !p.id.trim()) continue
      if (typeof p.name !== 'string' || !p.name.trim()) continue
      const part: CadModelPart = { id: p.id.trim(), name: p.name.trim() }
      const partBounds = parseBoundsMm(p.boundsMm)
      if (partBounds) part.boundsMm = partBounds
      parts.push(part)
    }
  }

  let triangleCount: number | undefined
  if (
    typeof record.triangleCount === 'number' &&
    Number.isFinite(record.triangleCount) &&
    record.triangleCount >= 0
  ) {
    triangleCount = Math.floor(record.triangleCount)
  }

  return {
    ...(boundsMm ? { boundsMm } : {}),
    parts,
    ...(triangleCount !== undefined ? { triangleCount } : {}),
  }
}

async function runWithTimeout(
  runner: CadCommandRunner,
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<CadCommandOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<CadCommandOutcome>((resolveOutcome) => {
    timer = setTimeout(() => {
      resolveOutcome({
        code: 124,
        stdout: '',
        stderr: `CAD container exceeded ${timeoutMs}ms timeout`,
        timedOut: true,
      })
    }, timeoutMs)
  })

  try {
    return await Promise.race([runner(command, args), timeoutPromise])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Create a sandboxed CAD runner instance.
 *
 * When `opts.commandRunner` is omitted, uses `execFile` against `docker` (or
 * `opts.runtimeBinary`) with `timeoutMs`. Passing a fake `commandRunner` runs
 * the full validation, workspace lifecycle, and argument builder without Docker.
 */
export function createCadRunner(opts: CreateCadRunnerOptions = {}): CadRunner {
  const runtimeBinary = validateRuntimeBinary(opts.runtimeBinary)
  const image =
    opts.image?.trim() ||
    process.env[CAD_RUNNER_IMAGE_ENV]?.trim() ||
    DEFAULT_CAD_RUNNER_IMAGE

  const timeoutMs = opts.timeoutMs ?? DEFAULT_CAD_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new CadRunnerError('INVALID_INPUT', 'timeoutMs must be a positive finite number')
  }

  const usesDefaultRunner = !opts.commandRunner
  const commandRunner = opts.commandRunner ?? createCadCommandRunner(timeoutMs)

  async function executeInSandbox(
    command: 'build' | 'convert',
    setupWorkDir: (workDir: string, outDir: string) => Promise<string | undefined>,
  ): Promise<{
    outDir: string
    workDir: string
    resolvedWorkDir: string
    stderr: string
    cleanup: () => Promise<void>
  }> {
    const workDir = await mkdtemp(join(tmpdir(), 'overseeker-cad-'))
    let resolvedWorkDir = workDir
    try {
      resolvedWorkDir = await realpath(workDir)
    } catch {
      resolvedWorkDir = workDir
    }
    const outDir = join(workDir, 'out')

    const cleanup = async () => {
      await rm(workDir, { recursive: true, force: true })
    }

    try {
      await mkdir(outDir, { recursive: true })
      const inputFilename = await setupWorkDir(workDir, outDir)

      const containerName = usesDefaultRunner
        ? `overseeker-cad-${randomUUID().replace(/-/g, '').slice(0, 12)}`
        : undefined

      const args = buildCadContainerArgs({
        image,
        workDir,
        command,
        ...(inputFilename ? { inputFilename } : {}),
        ...(containerName ? { containerName } : {}),
      })

      const outcome = await runWithTimeout(commandRunner, runtimeBinary, args, timeoutMs)
      const redactedStderr = redactHostPaths(outcome.stderr ?? '', workDir, resolvedWorkDir).trim()

      if (outcome.timedOut || outcome.code === 124) {
        throw new CadRunnerError(
          'TIMEOUT',
          `CAD sandbox timed out after ${timeoutMs}ms`,
          {
            exitCode: 124,
            ...(redactedStderr ? { stderr: redactedStderr } : {}),
          },
        )
      }

      if (outcome.code === 127) {
        throw new CadRunnerError(
          'RUNTIME_UNAVAILABLE',
          `Container runtime "${basename(runtimeBinary)}" is not installed or unavailable`,
          {
            exitCode: 127,
            ...(redactedStderr ? { stderr: redactedStderr } : {}),
          },
        )
      }

      if (outcome.code !== 0) {
        const detail = redactedStderr ? `: ${redactedStderr}` : ''
        throw new CadRunnerError(
          'EXECUTION_FAILED',
          `CAD container exited with code ${outcome.code}${detail}`,
          {
            exitCode: outcome.code,
            ...(redactedStderr ? { stderr: redactedStderr } : {}),
          },
        )
      }

      return { outDir, workDir, resolvedWorkDir, stderr: redactedStderr, cleanup }
    } catch (err) {
      await cleanup()
      if (err instanceof CadRunnerError) throw err
      const msg = err instanceof Error ? err.message : String(err)
      throw new CadRunnerError(
        'EXECUTION_FAILED',
        `CAD runner failed: ${redactHostPaths(msg, workDir, resolvedWorkDir)}`,
      )
    }
  }

  return {
    async runBuild123d({ script, parameters }) {
      if (typeof script !== 'string' || script.trim().length === 0) {
        throw new CadRunnerError('INVALID_INPUT', 'build123d script must be a non-empty string')
      }
      if (script.length > MAX_CAD_SCRIPT_CHARS) {
        throw new CadRunnerError(
          'PAYLOAD_TOO_LARGE',
          `build123d script exceeds ${MAX_CAD_SCRIPT_CHARS} character limit`,
        )
      }
      const cleanParams = validateParameters(parameters)

      const run = await executeInSandbox('build', async (workDir) => {
        await writeFile(join(workDir, 'script.py'), script, 'utf8')
        await writeFile(join(workDir, 'params.json'), JSON.stringify(cleanParams), 'utf8')
        return undefined
      })

      try {
        const glb = await readBoundedOutputFile(run.outDir, 'model.glb', MAX_CAD_BLOB_BYTES, true)
        if (!glb) {
          throw new CadRunnerError('INVALID_OUTPUT', 'Missing required CAD output file: model.glb')
        }
        validateCadBinaryMagic('glb', glb)

        const step = await readBoundedOutputFile(run.outDir, 'model.step', MAX_CAD_BLOB_BYTES, false)
        if (step) validateCadBinaryMagic('step', step)

        const stl = await readBoundedOutputFile(run.outDir, 'model.stl', MAX_CAD_BLOB_BYTES, false)
        if (stl) validateCadBinaryMagic('stl', stl)

        const threemf = await readBoundedOutputFile(
          run.outDir,
          'model.3mf',
          MAX_CAD_BLOB_BYTES,
          false,
        )
        if (threemf) validateCadBinaryMagic('3mf', threemf)

        const metaBuf = await readBoundedOutputFile(
          run.outDir,
          'meta.json',
          MAX_META_JSON_BYTES,
          false,
        )
        const meta = parseMetaJson(metaBuf)

        return {
          glb,
          ...(step ? { step } : {}),
          ...(stl ? { stl } : {}),
          ...(threemf ? { threemf } : {}),
          ...(meta.boundsMm ? { boundsMm: meta.boundsMm } : {}),
          parts: meta.parts,
          ...(meta.triangleCount !== undefined ? { triangleCount: meta.triangleCount } : {}),
          ...(run.stderr ? { stderr: run.stderr } : {}),
        }
      } finally {
        await run.cleanup()
      }
    },

    async convertModel({ filename, data }) {
      const safeFilename = sanitizeCadInputFilename(filename)
      const inputFormat = extensionToFormat(safeFilename)
      validateCadBinaryMagic(inputFormat, data)

      const run = await executeInSandbox('convert', async (workDir) => {
        const targetPath = resolve(workDir, safeFilename)
        const resolvedWork = resolve(workDir)
        if (!targetPath.startsWith(`${resolvedWork}/`) && !targetPath.startsWith(`${resolvedWork}\\`)) {
          throw new CadRunnerError('INVALID_INPUT', 'Sanitized filename escaped workspace')
        }
        await writeFile(targetPath, data)
        return safeFilename
      })

      try {
        const glb = await readBoundedOutputFile(run.outDir, 'model.glb', MAX_CAD_BLOB_BYTES, true)
        if (!glb) {
          throw new CadRunnerError('INVALID_OUTPUT', 'Missing required CAD output file: model.glb')
        }
        validateCadBinaryMagic('glb', glb)

        const metaBuf = await readBoundedOutputFile(
          run.outDir,
          'meta.json',
          MAX_META_JSON_BYTES,
          false,
        )
        const meta = parseMetaJson(metaBuf)

        return {
          glb,
          ...(inputFormat === 'step' ? { step: data } : {}),
          ...(inputFormat === 'stl' ? { stl: data } : {}),
          ...(inputFormat === '3mf' ? { threemf: data } : {}),
          ...(meta.boundsMm ? { boundsMm: meta.boundsMm } : {}),
          parts: meta.parts,
          ...(meta.triangleCount !== undefined ? { triangleCount: meta.triangleCount } : {}),
          ...(run.stderr ? { stderr: run.stderr } : {}),
        }
      } finally {
        await run.cleanup()
      }
    },
  }
}

export type { CommandOutcome, CommandRunner }
