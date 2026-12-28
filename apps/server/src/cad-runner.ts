/**
 * Hardened `--network=none` sandboxed parametric CAD runner.
 *
 * Executes parametric `build123d` scripts and converts imported `.step`,
 * `.stp`, `.stl`, `.3mf`, and `.glb` models exclusively inside a locked-down
 * container (`--network=none`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`,
 * `--read-only`, tmpfs `/tmp` + `/work`, memory/CPU/PID caps, non-root UID 1000,
 * bounded concurrency semaphore, and a hard kill timeout). Inputs and outputs
 * stream over container stdio as bounded POSIX tar archives — ZERO host bind
 * mounts, so macOS Colima/Lima, non-UID-1000 Linux hosts, Windows Docker Desktop,
 * and Dockerized hubs all work identically. Bare host `python3` is never executed.
 *
 * All host container invocations go through an injectable {@link CadCommandRunner}
 * compatible with `openchamber-provisioner.ts`'s {@link CommandRunner}, so full
 * unit tests run hermetically without Docker installed.
 */
import { parseModel3dJoints, parseModel3dSteps, type Model3dBuildStep, type Model3dJoint } from '@morehelm/shared'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import type { CommandOutcome, CommandRunner } from './openchamber-provisioner.js'
import { HttpError } from './tenancy.js'

/** Environment variable overriding the CAD runner container image. */
export const CAD_RUNNER_IMAGE_ENV = 'MOREHELM_CAD_RUNNER_IMAGE'

/** Default published multi-arch CAD runner container image. */
export const DEFAULT_CAD_RUNNER_IMAGE = 'ghcr.io/hzumbru1/morehelm-cad-runner:latest'

/** Maximum size for any single CAD input or exported binary blob (25 MiB). */
export const MAX_CAD_BLOB_BYTES = 25 * 1024 * 1024

/** Maximum combined stdio tar output size accepted from a CAD container (102 MiB). */
export const MAX_CAD_STDIO_TAR_BYTES = MAX_CAD_BLOB_BYTES * 4 + 2 * 1024 * 1024

/** Maximum length for a parametric `build123d` Python script. */
export const MAX_CAD_SCRIPT_CHARS = 200_000

/** Hard execution timeout per CAD container invocation (60 seconds). */
export const DEFAULT_CAD_TIMEOUT_MS = 60_000

/** Default resource limits for the CAD sandbox container. */
export const DEFAULT_CAD_MEMORY_LIMIT = '2g'
export const DEFAULT_CAD_PIDS_LIMIT = 64
export const DEFAULT_CAD_CPUS = '2'
export const DEFAULT_CAD_WORK_TMPFS_SIZE = '512m'

/** Default concurrency bounds for {@link createCadRunner}. */
export const DEFAULT_CAD_MAX_CONCURRENT = 2
export const DEFAULT_CAD_MAX_QUEUE = 8

/** Valid CAD parameter identifier pattern (shared across runner, MCP, and manifest validation). */
export const CAD_PARAM_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/

/** Prototype-pollution keys always forbidden as CAD parameter names. */
export const RESERVED_CAD_PARAM_NAMES: ReadonlySet<string> = new Set([
  'constructor',
  'prototype',
  '__proto__',
])

/** Safety ceilings for binary format validation. */
const MAX_STL_TRIANGLES = 2_000_000
const MAX_3MF_ZIP_ENTRIES = 2_000
const MAX_3MF_UNCOMPRESSED_BYTES = 100 * 1024 * 1024
const MAX_META_JSON_BYTES = 1 * 1024 * 1024
const MAX_PARAMS_COUNT = 200
const MAX_STDERR_CHARS = 4_096
const MAX_TAR_ENTRIES = 32
const GLB_JSON_CHUNK_TYPE = 0x4e4f534a // 'JSON' little-endian

const ALLOWED_CAD_EXTENSIONS = new Set(['.step', '.stp', '.stl', '.3mf', '.glb'])
const ALLOWED_RUNTIME_BASENAMES = new Set(['docker', 'podman', 'nerdctl', 'finch'])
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

/** What the runner worked out about a model, for the agent. Runner images before this report none. */
export interface CadReview {
  parts?: Array<{ id: string; minMm: number[]; maxMm: number[]; volumeMm3: number }>
  /** Volume shared by two parts. Absent when not checked (mesh imports). */
  overlaps?: Array<{ a: string; b: string; volumeMm3: number }>
  overlapPairsSkipped?: number
  /** Which colour each part has in the picture. */
  colours?: Array<{ id: string; colour: string }>
}

/** Result of a sandboxed parametric CAD build or model conversion. */
export interface CadRunOutput {
  review?: CadReview
  /** PNG with four views of the model. */
  preview?: Buffer
  glb: Buffer
  step?: Buffer
  stl?: Buffer
  threemf?: Buffer
  boundsMm?: CadBoundsMm
  parts: CadModelPart[]
  triangleCount?: number
  /** Movements the script declared. Absent from runner images before this. */
  joints?: Model3dJoint[]
  steps?: Model3dBuildStep[]
  stderr?: string
}

/** Options passed to {@link CadCommandRunner} for binary `--stdio` execution. */
export interface CadCommandOptions {
  /** Binary input stream written to the container's stdin (POSIX tar archive). */
  stdin?: Buffer
  /** Hard byte cap for binary stdout collected from the container. */
  maxStdoutBytes?: number
}

/** Outcome returned by {@link CadCommandRunner} (compatible with {@link CommandOutcome}). */
export interface CadCommandOutcome extends CommandOutcome {
  /** Raw binary stdout bytes (tar archive in `--stdio` mode). */
  stdoutBuffer?: Buffer
  timedOut?: boolean
  stdoutOverflow?: boolean
}

/**
 * Injectable host command runner compatible with `openchamber-provisioner.ts`'s
 * {@link CommandRunner}, extended with optional binary stdio options.
 */
export type CadCommandRunner = (
  command: string,
  args: readonly string[],
  options?: CadCommandOptions,
) => Promise<CadCommandOutcome>

/** Structured error codes thrown by {@link CadRunnerError}. */
export type CadRunnerErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_FORMAT'
  | 'PAYLOAD_TOO_LARGE'
  | 'CONCURRENCY_LIMIT'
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
          : code === 'CONCURRENCY_LIMIT'
            ? 503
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
  command: 'build' | 'convert'
  inputFilename?: string
  memoryLimit?: string
  pidsLimit?: number
  cpus?: string
  workTmpfsSize?: string
  containerName?: string
}

/** Options for {@link createCadRunner}. */
export interface CreateCadRunnerOptions {
  commandRunner?: CadCommandRunner
  runtimeBinary?: string
  image?: string
  timeoutMs?: number
  /** Maximum number of concurrently running CAD containers (default 2). */
  maxConcurrent?: number
  /** Maximum number of jobs queued waiting for a CAD container slot (default 8). */
  maxQueue?: number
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
    .replace(/\/tmp\/morehelm-cad-[A-Za-z0-9._-]+/g, '/work')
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

  if (eocdOffset === -1) {
    throw new CadRunnerError(
      'INVALID_FORMAT',
      'Invalid 3MF payload: missing ZIP End of Central Directory (PK\\x05\\x06)',
    )
  }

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

function isSafeGlbDataUri(uri: string): boolean {
  if (uri.length === 0 || uri !== uri.trim() || hasControlChars(uri)) return false
  return /^data:/i.test(uri)
}

function validateGlbPayload(data: Buffer): void {
  if (
    data.length < 20 ||
    data[0] !== 0x67 ||
    data[1] !== 0x6c ||
    data[2] !== 0x54 ||
    data[3] !== 0x46
  ) {
    throw new CadRunnerError(
      'INVALID_FORMAT',
      'Invalid GLB payload: expected 4-byte "glTF" header, version 2, and JSON chunk',
    )
  }

  const version = data.readUInt32LE(4)
  if (version !== 2) {
    throw new CadRunnerError(
      'INVALID_FORMAT',
      `Unsupported GLB version ${version}; expected glTF 2.0`,
    )
  }

  const declaredLength = data.readUInt32LE(8)
  if (declaredLength > MAX_CAD_BLOB_BYTES) {
    throw new CadRunnerError(
      'PAYLOAD_TOO_LARGE',
      'GLB header declares length exceeding maximum blob size',
    )
  }
  if (declaredLength !== data.length) {
    throw new CadRunnerError(
      'INVALID_FORMAT',
      `Invalid GLB payload: declared length (${declaredLength}) does not match actual size (${data.length})`,
    )
  }

  const jsonChunkLength = data.readUInt32LE(12)
  const jsonChunkType = data.readUInt32LE(16)
  if (jsonChunkType !== GLB_JSON_CHUNK_TYPE) {
    throw new CadRunnerError(
      'INVALID_FORMAT',
      'Invalid GLB payload: first chunk must be JSON (0x4E4F534A)',
    )
  }
  if (jsonChunkLength === 0 || 20 + jsonChunkLength > data.length) {
    throw new CadRunnerError(
      'INVALID_FORMAT',
      'Invalid GLB payload: empty or truncated JSON chunk',
    )
  }

  let gltf: unknown
  try {
    gltf = JSON.parse(data.subarray(20, 20 + jsonChunkLength).toString('utf8'))
  } catch {
    throw new CadRunnerError('INVALID_FORMAT', 'Invalid GLB payload: malformed glTF JSON chunk')
  }
  if (typeof gltf !== 'object' || gltf === null || Array.isArray(gltf)) {
    throw new CadRunnerError('INVALID_FORMAT', 'Invalid GLB payload: glTF JSON root must be an object')
  }

  const doc = gltf as Record<string, unknown>
  for (const field of ['buffers', 'images'] as const) {
    const list = doc[field]
    if (list === undefined) continue
    if (!Array.isArray(list)) {
      throw new CadRunnerError('INVALID_FORMAT', `Invalid GLB payload: "${field}" must be an array`)
    }
    for (let i = 0; i < list.length; i += 1) {
      const entry = list[i]
      if (typeof entry !== 'object' || entry === null) continue
      const uri = (entry as Record<string, unknown>).uri
      if (uri === undefined) continue
      if (typeof uri !== 'string' || !isSafeGlbDataUri(uri)) {
        throw new CadRunnerError(
          'INVALID_FORMAT',
          `Invalid GLB payload: ${field}[${i}].uri must be an embedded data: URI (external and relative URIs are forbidden)`,
        )
      }
    }
  }

  // Verify subsequent chunk headers (e.g. BIN chunk) fit within declared file length.
  let offset = 20 + jsonChunkLength
  while (offset < data.length) {
    if (offset + 8 > data.length) {
      throw new CadRunnerError('INVALID_FORMAT', 'Invalid GLB payload: truncated trailing chunk header')
    }
    const chunkLength = data.readUInt32LE(offset)
    if (offset + 8 + chunkLength > data.length) {
      throw new CadRunnerError('INVALID_FORMAT', 'Invalid GLB payload: chunk exceeds file length')
    }
    offset += 8 + chunkLength
  }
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
      validateGlbPayload(data)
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
 * Construct hardened container runtime argv (`docker run ...`) for `--stdio` CAD execution.
 * Uses ephemeral tmpfs mounts for `/tmp` and `/work` with zero host bind mounts.
 */
export function buildCadContainerArgs(opts: BuildCadContainerArgsOptions): string[] {
  const image = opts.image?.trim() ?? ''
  if (!image || hasControlChars(image) || /\s/.test(image) || image.startsWith('-')) {
    throw new CadRunnerError('INVALID_INPUT', 'Invalid CAD runner container image reference')
  }

  const memoryLimit = (opts.memoryLimit ?? DEFAULT_CAD_MEMORY_LIMIT).trim()
  if (!MEMORY_LIMIT_RE.test(memoryLimit)) {
    throw new CadRunnerError('INVALID_INPUT', `Invalid memory limit: ${memoryLimit}`)
  }

  const workTmpfsSize = (opts.workTmpfsSize ?? DEFAULT_CAD_WORK_TMPFS_SIZE).trim()
  if (!MEMORY_LIMIT_RE.test(workTmpfsSize)) {
    throw new CadRunnerError('INVALID_INPUT', `Invalid work tmpfs size: ${workTmpfsSize}`)
  }

  const pidsLimit = opts.pidsLimit ?? DEFAULT_CAD_PIDS_LIMIT
  if (!Number.isInteger(pidsLimit) || pidsLimit < 1 || pidsLimit > 4096) {
    throw new CadRunnerError('INVALID_INPUT', `Invalid pids limit: ${pidsLimit}`)
  }

  const cpus = (opts.cpus ?? DEFAULT_CAD_CPUS).trim()
  if (!CPUS_RE.test(cpus) || Number(cpus) <= 0) {
    throw new CadRunnerError('INVALID_INPUT', `Invalid CPU limit: ${cpus}`)
  }

  const args: string[] = ['run', '--rm', '-i']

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
    '--tmpfs',
    `/work:rw,nosuid,size=${workTmpfsSize},uid=1000,gid=1000`,
    '--pids-limit',
    String(pidsLimit),
    '--memory',
    memoryLimit,
    '--cpus',
    cpus,
    '--user',
    '1000:1000',
    image,
    opts.command,
    '--stdio',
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

/** Return true when `name` is a valid, non-reserved CAD parameter identifier. */
export function isValidCadParamName(name: string): boolean {
  return (
    typeof name === 'string' &&
    CAD_PARAM_NAME_RE.test(name) &&
    !RESERVED_CAD_PARAM_NAMES.has(name)
  )
}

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
    if (!isValidCadParamName(key)) {
      throw new CadRunnerError('INVALID_INPUT', `Invalid parameter name "${key}"`)
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new CadRunnerError('INVALID_INPUT', `Parameter "${key}" must be a finite number`)
    }
    clean[key] = value
  }
  return clean
}

/* ------------------------------------------------------------------------- */
/* Minimal POSIX USTAR/PAX tar archive encoder & hardened decoder            */
/* ------------------------------------------------------------------------- */

function buildUstarHeaderBlock(opts: {
  name: string
  size: number
  typeflag: number
}): Buffer {
  const header = Buffer.alloc(512, 0)
  const nameBuf = Buffer.from(opts.name, 'utf8')
  nameBuf.copy(header, 0, 0, Math.min(nameBuf.length, 100))

  header.write('0000644\0', 100, 'ascii')
  header.write('0000000\0', 108, 'ascii')
  header.write('0000000\0', 116, 'ascii')

  const octalSize = opts.size.toString(8)
  if (octalSize.length > 11) {
    throw new CadRunnerError('PAYLOAD_TOO_LARGE', 'Tar entry size exceeds USTAR header range')
  }
  header.write(`${octalSize.padStart(11, '0')}\0`, 124, 'ascii')
  header.write('00000000000\0', 136, 'ascii')
  header.fill(0x20, 148, 156) // Checksum field spaces while computing sum
  header[156] = opts.typeflag
  header.write('ustar\0', 257, 'ascii')
  header.write('00', 263, 'ascii')

  let sum = 0
  for (let i = 0; i < 512; i += 1) {
    sum += header[i]!
  }
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
  return header
}

function formatPaxRecord(key: string, value: string): Buffer {
  const suffix = Buffer.from(` ${key}=${value}\n`, 'utf8')
  let totalLen = suffix.length + 1
  while (true) {
    const lenStr = String(totalLen)
    const nextLen = Buffer.byteLength(lenStr, 'ascii') + suffix.length
    if (nextLen === totalLen) {
      return Buffer.concat([Buffer.from(lenStr, 'ascii'), suffix])
    }
    totalLen = nextLen
  }
}

/**
 * Create an in-memory POSIX USTAR (with PAX path extension when >100 bytes) tar
 * archive containing flat regular files for streaming into the CAD container.
 */
export function createTarArchive(
  entries: ReadonlyArray<{ name: string; data: Buffer }>,
): Buffer {
  const chunks: Buffer[] = []
  for (const entry of entries) {
    if (
      !entry.name ||
      hasControlChars(entry.name) ||
      entry.name.includes('/') ||
      entry.name.includes('\\') ||
      entry.name === '.' ||
      entry.name === '..'
    ) {
      throw new CadRunnerError('INVALID_INPUT', `Invalid tar entry name "${entry.name}"`)
    }
    const nameBytes = Buffer.byteLength(entry.name, 'utf8')
    if (nameBytes > 100) {
      const paxPayload = formatPaxRecord('path', entry.name)
      chunks.push(
        buildUstarHeaderBlock({
          name: 'PaxHeaders/entry',
          size: paxPayload.length,
          typeflag: 0x78, // 'x' PAX extended header
        }),
      )
      chunks.push(paxPayload)
      const paxPad = (512 - (paxPayload.length % 512)) % 512
      if (paxPad > 0) chunks.push(Buffer.alloc(paxPad, 0))
    }

    chunks.push(
      buildUstarHeaderBlock({
        name: entry.name,
        size: entry.data.length,
        typeflag: 0x30, // '0' regular file
      }),
    )
    if (entry.data.length > 0) {
      chunks.push(entry.data)
      const pad = (512 - (entry.data.length % 512)) % 512
      if (pad > 0) chunks.push(Buffer.alloc(pad, 0))
    }
  }
  // Standard tar trailer: two 512-byte zero blocks.
  chunks.push(Buffer.alloc(1024, 0))
  return Buffer.concat(chunks)
}

function isAllZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < block.length; i += 1) {
    if (block[i] !== 0) return false
  }
  return true
}

function parseTarOctal(buf: Buffer, offset: number, length: number): number {
  let raw = buf.subarray(offset, offset + length).toString('ascii')
  const nulIdx = raw.indexOf('\0')
  if (nulIdx >= 0) raw = raw.slice(0, nulIdx)
  raw = raw.trim()
  if (!raw) return 0
  if (!/^[0-7]+$/.test(raw)) {
    throw new CadRunnerError('INVALID_OUTPUT', 'Invalid numeric header field in CAD output tar')
  }
  const parsed = Number.parseInt(raw, 8)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new CadRunnerError('INVALID_OUTPUT', 'Out-of-range header field in CAD output tar')
  }
  return parsed
}

function readTarAsciiField(buf: Buffer, offset: number, length: number): string {
  const slice = buf.subarray(offset, offset + length)
  const nulIdx = slice.indexOf(0)
  return (nulIdx >= 0 ? slice.subarray(0, nulIdx) : slice).toString('utf8')
}

function parsePaxHeaders(payload: Buffer): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>
  let pos = 0
  while (pos < payload.length) {
    const spIdx = payload.indexOf(0x20, pos)
    if (spIdx <= pos) break
    const len = Number.parseInt(payload.subarray(pos, spIdx).toString('ascii'), 10)
    if (!Number.isInteger(len) || len <= 0 || pos + len > payload.length) {
      throw new CadRunnerError('INVALID_OUTPUT', 'Malformed PAX extended header in CAD output tar')
    }
    const record = payload.subarray(spIdx + 1, pos + len).toString('utf8')
    const trimmed = record.endsWith('\n') ? record.slice(0, -1) : record
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx > 0) {
      out[trimmed.slice(0, eqIdx)] = trimmed.slice(eqIdx + 1)
    }
    pos += len
  }
  return out
}

/**
 * Parse a flat POSIX USTAR/PAX tar archive emitted by the CAD container,
 * strictly rejecting symlinks, hardlinks, traversal, special files, corrupt
 * checksums, duplicate filenames, and oversized payloads.
 */
export function parseTarArchive(
  tarData: Buffer,
  opts?: { maxTotalBytes?: number; maxFileBytes?: number; maxEntries?: number },
): Map<string, Buffer> {
  const maxTotalBytes = opts?.maxTotalBytes ?? MAX_CAD_STDIO_TAR_BYTES
  const maxFileBytes = opts?.maxFileBytes ?? MAX_CAD_BLOB_BYTES
  const maxEntries = opts?.maxEntries ?? MAX_TAR_ENTRIES

  if (!Buffer.isBuffer(tarData) || tarData.length === 0) {
    throw new CadRunnerError('INVALID_OUTPUT', 'CAD container returned empty output tar archive')
  }
  if (tarData.length > maxTotalBytes) {
    throw new CadRunnerError(
      'PAYLOAD_TOO_LARGE',
      `CAD output tar (${tarData.length} bytes) exceeds ${maxTotalBytes} byte limit`,
    )
  }

  const files = new Map<string, Buffer>()
  let offset = 0
  let pendingPax: Record<string, string> | undefined

  while (offset < tarData.length) {
    if (offset + 512 > tarData.length) {
      throw new CadRunnerError('INVALID_OUTPUT', 'Truncated tar header from CAD container')
    }
    const header = tarData.subarray(offset, offset + 512)
    if (isAllZeroBlock(header)) {
      break
    }

    const storedChecksum = parseTarOctal(header, 148, 8)
    let computedChecksum = 0
    for (let i = 0; i < 512; i += 1) {
      computedChecksum += i >= 148 && i < 156 ? 0x20 : header[i]!
    }
    if (storedChecksum !== computedChecksum) {
      throw new CadRunnerError('INVALID_OUTPUT', 'Corrupt tar header checksum from CAD container')
    }

    const typeflag = header[156]!
    let size = parseTarOctal(header, 124, 12)
    if (pendingPax?.size !== undefined && (typeflag === 0x30 || typeflag === 0x00)) {
      const paxSize = Number.parseInt(pendingPax.size, 10)
      if (!Number.isSafeInteger(paxSize) || paxSize < 0) {
        throw new CadRunnerError('INVALID_OUTPUT', 'Invalid PAX size in CAD output tar')
      }
      size = paxSize
    }

    const dataStart = offset + 512
    const paddedSize = Math.ceil(size / 512) * 512
    if (dataStart + paddedSize > tarData.length) {
      throw new CadRunnerError('INVALID_OUTPUT', 'Truncated tar entry payload from CAD container')
    }
    const payload = tarData.subarray(dataStart, dataStart + size)
    offset = dataStart + paddedSize

    if (typeflag === 0x78) {
      // 'x': PAX extended header for the next entry.
      if (size > 64 * 1024) {
        throw new CadRunnerError('INVALID_OUTPUT', 'Oversized PAX header in CAD output tar')
      }
      pendingPax = parsePaxHeaders(payload)
      continue
    }
    if (typeflag === 0x67) {
      // 'g': PAX global header — ignore safely.
      continue
    }

    if (typeflag === 0x31 || typeflag === 0x32) {
      throw new CadRunnerError(
        'INVALID_OUTPUT',
        'CAD output tar contains forbidden symlink or hardlink entry',
      )
    }
    if (typeflag !== 0x30 && typeflag !== 0x00) {
      throw new CadRunnerError(
        'INVALID_OUTPUT',
        'CAD output tar contains unsupported non-regular file entry',
      )
    }

    const rawPrefix = readTarAsciiField(header, 345, 155)
    const rawName = readTarAsciiField(header, 0, 100)
    const combinedName = pendingPax?.path ?? (rawPrefix ? `${rawPrefix}/${rawName}` : rawName)
    pendingPax = undefined

    const cleanName = combinedName.startsWith('./') ? combinedName.slice(2) : combinedName
    if (
      !cleanName ||
      hasControlChars(cleanName) ||
      cleanName.includes('/') ||
      cleanName.includes('\\') ||
      cleanName === '.' ||
      cleanName === '..'
    ) {
      throw new CadRunnerError(
        'INVALID_OUTPUT',
        `Refusing to read unsafe CAD output entry "${combinedName}"`,
      )
    }

    if (files.has(cleanName)) {
      throw new CadRunnerError(
        'INVALID_OUTPUT',
        `Duplicate CAD output entry "${cleanName}" in tar archive`,
      )
    }
    if (files.size >= maxEntries) {
      throw new CadRunnerError('INVALID_OUTPUT', 'CAD output tar exceeds maximum entry count')
    }
    if (size > maxFileBytes) {
      throw new CadRunnerError(
        'PAYLOAD_TOO_LARGE',
        `CAD output "${cleanName}" (${size} bytes) exceeds ${maxFileBytes} byte limit`,
      )
    }

    files.set(cleanName, Buffer.from(payload))
  }

  return files
}

/**
 * Default `spawn`-backed binary stdio container command runner with hard kill
 * timeout and bounded stdout cap. Never invokes a shell and reaps timed-out
 * or oversized named containers.
 */
export function createCadCommandRunner(
  timeoutMs: number = DEFAULT_CAD_TIMEOUT_MS,
): CadCommandRunner {
  const execFileAsync = promisify(execFile)
  return async (command, args, options) => {
    const maxStdoutBytes = options?.maxStdoutBytes ?? MAX_CAD_STDIO_TAR_BYTES
    const maxStderrBytes = 64 * 1024

    const reapContainer = async () => {
      const nameIdx = args.indexOf('--name')
      const containerName = nameIdx >= 0 ? args[nameIdx + 1] : undefined
      if (containerName && CONTAINER_NAME_RE.test(containerName)) {
        try {
          await execFileAsync(command, ['rm', '-f', containerName], {
            timeout: 5_000,
            windowsHide: true,
          })
        } catch {
          // Best-effort reap of timed-out or oversized container.
        }
      }
    }

    return new Promise<CadCommandOutcome>((resolveOutcome) => {
      let settled = false
      let timedOut = false
      let stdoutOverflow = false
      const stdoutChunks: Buffer[] = []
      let stdoutTotal = 0
      const stderrChunks: Buffer[] = []
      let stderrTotal = 0

      const child = spawn(command, [...args], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })

      const finish = async (outcome: CadCommandOutcome) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (outcome.timedOut || outcome.stdoutOverflow) {
          await reapContainer()
        }
        resolveOutcome(outcome)
      }

      const timer = setTimeout(() => {
        timedOut = true
        try {
          child.kill('SIGKILL')
        } catch {
          // Process may already have exited.
        }
        const stderrText =
          Buffer.concat(stderrChunks, stderrTotal).toString('utf8') ||
          `CAD container exceeded ${timeoutMs}ms timeout`
        void finish({
          code: 124,
          stdout: '',
          stdoutBuffer: Buffer.alloc(0),
          stderr: stderrText,
          timedOut: true,
        })
      }, timeoutMs)

      child.stdin.on('error', () => {
        // Ignore EPIPE / destroyed-stream errors when the container exits early.
      })

      child.stdout.on('data', (chunk: Buffer) => {
        if (stdoutOverflow || timedOut) return
        if (stdoutTotal + chunk.length > maxStdoutBytes) {
          stdoutOverflow = true
          try {
            child.kill('SIGKILL')
          } catch {
            // Ignore kill race.
          }
          void finish({
            code: 1,
            stdout: '',
            stdoutBuffer: Buffer.alloc(0),
            stderr: `CAD container output exceeded ${maxStdoutBytes} byte limit`,
            stdoutOverflow: true,
          })
          return
        }
        stdoutChunks.push(chunk)
        stdoutTotal += chunk.length
      })

      child.stderr.on('data', (chunk: Buffer) => {
        if (stderrTotal >= maxStderrBytes) return
        const remaining = maxStderrBytes - stderrTotal
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
        stderrChunks.push(slice)
        stderrTotal += slice.length
      })

      child.on('error', (err) => {
        const errCode = (err as { code?: unknown }).code
        const code = errCode === 'ENOENT' ? 127 : 1
        const stderrText =
          Buffer.concat(stderrChunks, stderrTotal).toString('utf8') || err.message || ''
        void finish({
          code,
          stdout: '',
          stdoutBuffer: Buffer.alloc(0),
          stderr: stderrText,
          timedOut,
          stdoutOverflow,
        })
      })

      child.on('close', (exitCode) => {
        const stderrText = Buffer.concat(stderrChunks, stderrTotal).toString('utf8')
        const code = timedOut ? 124 : typeof exitCode === 'number' ? exitCode : 1
        void finish({
          code,
          stdout: '',
          stdoutBuffer:
            stdoutOverflow || timedOut
              ? Buffer.alloc(0)
              : Buffer.concat(stdoutChunks, stdoutTotal),
          stderr: stderrText,
          timedOut,
          stdoutOverflow,
        })
      })

      if (options?.stdin && options.stdin.length > 0) {
        child.stdin.end(options.stdin)
      } else {
        child.stdin.end()
      }
    })
  }
}

function readBoundedTarOutput(
  files: ReadonlyMap<string, Buffer>,
  filename: string,
  maxBytes: number,
  required: boolean,
): Buffer | undefined {
  const buf = files.get(filename)
  if (!buf) {
    if (!required) return undefined
    throw new CadRunnerError('INVALID_OUTPUT', `Missing required CAD output file: ${filename}`)
  }
  if (buf.length === 0) {
    throw new CadRunnerError('INVALID_OUTPUT', `CAD output "${filename}" is empty`)
  }
  if (buf.length > maxBytes) {
    throw new CadRunnerError(
      'PAYLOAD_TOO_LARGE',
      `CAD output "${filename}" (${buf.length} bytes) exceeds ${maxBytes} byte limit`,
    )
  }
  return buf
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

const PNG_MAGIC = Buffer.from('89504e470d0a1a0a', 'hex')
const MAX_PREVIEW_BYTES = 2 * 1024 * 1024

/** A picture is extra: one that is missing or not a sensible PNG is dropped, never an error. */
function readPreview(files: ReadonlyMap<string, Buffer>): Buffer | undefined {
  const png = files.get('preview.png')
  return png && png.length <= MAX_PREVIEW_BYTES && png.subarray(0, 8).equals(PNG_MAGIC) ? png : undefined
}

function parseReview(raw: unknown): CadReview | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const r = raw as Record<string, unknown>
  const text = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 200
  const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v)
  const vec = (v: unknown) => Array.isArray(v) && v.length === 3 && v.every(num)
  const list = <T>(v: unknown, ok: (e: Record<string, unknown>) => boolean): T[] | undefined =>
    Array.isArray(v)
      ? (v.filter((e) => typeof e === 'object' && e !== null && ok(e)).slice(0, 500) as T[])
      : undefined
  const parts = list<NonNullable<CadReview['parts']>[number]>(
    r.parts,
    (e) => text(e.id) && vec(e.minMm) && vec(e.maxMm) && num(e.volumeMm3),
  )
  const overlaps = list<NonNullable<CadReview['overlaps']>[number]>(
    r.overlaps,
    (e) => text(e.a) && text(e.b) && num(e.volumeMm3),
  )
  const colours = list<NonNullable<CadReview['colours']>[number]>(r.colours, (e) => text(e.id) && text(e.colour))
  return {
    ...(parts ? { parts } : {}),
    ...(overlaps ? { overlaps } : {}),
    ...(num(r.overlapPairsSkipped) ? { overlapPairsSkipped: r.overlapPairsSkipped as number } : {}),
    ...(colours ? { colours } : {}),
  }
}

function parseMetaJson(buf: Buffer | undefined): {
  review?: CadReview
  boundsMm?: CadBoundsMm
  parts: CadModelPart[]
  triangleCount?: number
  joints?: Model3dJoint[]
  steps?: Model3dBuildStep[]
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

  const review = parseReview(record.review)
  const joints = Array.isArray(record.joints)
    ? parseModel3dJoints(record.joints, parts.map((p) => p.id))
    : undefined

  const steps = parseModel3dSteps(record.steps, parts.map((p) => p.id))
  return {
    ...(steps.length > 0 ? { steps } : {}),
    ...(review ? { review } : {}),
    ...(joints ? { joints } : {}),
    ...(boundsMm ? { boundsMm } : {}),
    parts,
    ...(triangleCount !== undefined ? { triangleCount } : {}),
  }
}

function createBoundedSemaphore(maxConcurrent: number, maxQueue: number) {
  let active = 0
  const waiters: Array<() => void> = []

  async function acquire(): Promise<() => void> {
    if (active < maxConcurrent) {
      active += 1
    } else {
      if (waiters.length >= maxQueue) {
        throw new CadRunnerError(
          'CONCURRENCY_LIMIT',
          `CAD runner concurrency queue is full (max ${maxConcurrent} active, ${maxQueue} queued); please retry shortly`,
        )
      }
      await new Promise<void>((resolveWaiter) => {
        waiters.push(resolveWaiter)
      })
    }

    let released = false
    return () => {
      if (released) return
      released = true
      const next = waiters.shift()
      if (next) {
        next()
      } else {
        active = Math.max(0, active - 1)
      }
    }
  }

  return { acquire }
}

async function runWithTimeout(
  runner: CadCommandRunner,
  command: string,
  args: readonly string[],
  options: CadCommandOptions,
  timeoutMs: number,
): Promise<CadCommandOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<CadCommandOutcome>((resolveOutcome) => {
    timer = setTimeout(() => {
      resolveOutcome({
        code: 124,
        stdout: '',
        stdoutBuffer: Buffer.alloc(0),
        stderr: `CAD container exceeded ${timeoutMs}ms timeout`,
        timedOut: true,
      })
    }, timeoutMs)
  })

  try {
    return await Promise.race([runner(command, args, options), timeoutPromise])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Create a sandboxed CAD runner instance.
 *
 * When `opts.commandRunner` is omitted, uses `spawn` against `docker` (or
 * `opts.runtimeBinary`) with `--stdio` tar streaming, a bounded concurrency
 * semaphore, and `timeoutMs`. Passing a fake `commandRunner` runs the full
 * validation, tar streaming, semaphore, and argument builder without Docker.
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

  const maxConcurrent = opts.maxConcurrent ?? DEFAULT_CAD_MAX_CONCURRENT
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 32) {
    throw new CadRunnerError('INVALID_INPUT', 'maxConcurrent must be an integer between 1 and 32')
  }

  const maxQueue = opts.maxQueue ?? DEFAULT_CAD_MAX_QUEUE
  if (!Number.isInteger(maxQueue) || maxQueue < 0 || maxQueue > 128) {
    throw new CadRunnerError('INVALID_INPUT', 'maxQueue must be an integer between 0 and 128')
  }

  const usesDefaultRunner = !opts.commandRunner
  const commandRunner = opts.commandRunner ?? createCadCommandRunner(timeoutMs)
  const semaphore = createBoundedSemaphore(maxConcurrent, maxQueue)

  async function executeInSandbox(
    command: 'build' | 'convert',
    stdinEntries: ReadonlyArray<{ name: string; data: Buffer }>,
    inputFilename?: string,
  ): Promise<{
    files: Map<string, Buffer>
    stderr: string
  }> {
    const release = await semaphore.acquire()
    try {
      const stdinTar = createTarArchive(stdinEntries)
      const containerName = usesDefaultRunner
        ? `morehelm-cad-${randomUUID().replace(/-/g, '').slice(0, 12)}`
        : undefined

      const args = buildCadContainerArgs({
        image,
        command,
        ...(inputFilename ? { inputFilename } : {}),
        ...(containerName ? { containerName } : {}),
      })

      const outcome = await runWithTimeout(
        commandRunner,
        runtimeBinary,
        args,
        { stdin: stdinTar, maxStdoutBytes: MAX_CAD_STDIO_TAR_BYTES },
        timeoutMs,
      )
      const redactedStderr = redactHostPaths(outcome.stderr ?? '').trim()

      if (outcome.stdoutOverflow) {
        throw new CadRunnerError(
          'PAYLOAD_TOO_LARGE',
          `CAD container output exceeded ${MAX_CAD_STDIO_TAR_BYTES} byte limit`,
          {
            ...(redactedStderr ? { stderr: redactedStderr } : {}),
          },
        )
      }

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

      const stdoutTar =
        outcome.stdoutBuffer !== undefined
          ? outcome.stdoutBuffer
          : outcome.stdout
            ? Buffer.from(outcome.stdout, 'latin1')
            : Buffer.alloc(0)

      const files = parseTarArchive(stdoutTar, {
        maxTotalBytes: MAX_CAD_STDIO_TAR_BYTES,
        maxFileBytes: MAX_CAD_BLOB_BYTES,
      })

      return { files, stderr: redactedStderr }
    } catch (err) {
      if (err instanceof CadRunnerError) throw err
      const msg = err instanceof Error ? err.message : String(err)
      throw new CadRunnerError('EXECUTION_FAILED', `CAD runner failed: ${redactHostPaths(msg)}`)
    } finally {
      release()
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

      const run = await executeInSandbox('build', [
        { name: 'script.py', data: Buffer.from(script, 'utf8') },
        { name: 'params.json', data: Buffer.from(JSON.stringify(cleanParams), 'utf8') },
      ])

      const glb = readBoundedTarOutput(run.files, 'model.glb', MAX_CAD_BLOB_BYTES, true)
      if (!glb) {
        throw new CadRunnerError('INVALID_OUTPUT', 'Missing required CAD output file: model.glb')
      }
      validateCadBinaryMagic('glb', glb)

      const step = readBoundedTarOutput(run.files, 'model.step', MAX_CAD_BLOB_BYTES, false)
      if (step) validateCadBinaryMagic('step', step)

      const stl = readBoundedTarOutput(run.files, 'model.stl', MAX_CAD_BLOB_BYTES, false)
      if (stl) validateCadBinaryMagic('stl', stl)

      const threemf = readBoundedTarOutput(run.files, 'model.3mf', MAX_CAD_BLOB_BYTES, false)
      if (threemf) validateCadBinaryMagic('3mf', threemf)

      const metaBuf = readBoundedTarOutput(run.files, 'meta.json', MAX_META_JSON_BYTES, false)
      const meta = parseMetaJson(metaBuf)
      const preview = readPreview(run.files)

      return {
        glb,
        ...(step ? { step } : {}),
        ...(stl ? { stl } : {}),
        ...(threemf ? { threemf } : {}),
        ...(meta.boundsMm ? { boundsMm: meta.boundsMm } : {}),
        parts: meta.parts,
        ...(meta.review ? { review: meta.review } : {}),
        ...(meta.joints ? { joints: meta.joints } : {}),
        ...(meta.steps ? { steps: meta.steps } : {}),
        ...(preview ? { preview } : {}),
        ...(meta.triangleCount !== undefined ? { triangleCount: meta.triangleCount } : {}),
        ...(run.stderr ? { stderr: run.stderr } : {}),
      }
    },

    async convertModel({ filename, data }) {
      const safeFilename = sanitizeCadInputFilename(filename)
      const inputFormat = extensionToFormat(safeFilename)
      validateCadBinaryMagic(inputFormat, data)

      const run = await executeInSandbox(
        'convert',
        [{ name: safeFilename, data }],
        safeFilename,
      )

      const glb = readBoundedTarOutput(run.files, 'model.glb', MAX_CAD_BLOB_BYTES, true)
      if (!glb) {
        throw new CadRunnerError('INVALID_OUTPUT', 'Missing required CAD output file: model.glb')
      }
      validateCadBinaryMagic('glb', glb)

      const metaBuf = readBoundedTarOutput(run.files, 'meta.json', MAX_META_JSON_BYTES, false)
      const meta = parseMetaJson(metaBuf)
      const preview = readPreview(run.files)

      return {
        glb,
        ...(inputFormat === 'step' ? { step: data } : {}),
        ...(inputFormat === 'stl' ? { stl: data } : {}),
        ...(inputFormat === '3mf' ? { threemf: data } : {}),
        ...(meta.boundsMm ? { boundsMm: meta.boundsMm } : {}),
        parts: meta.parts,
        ...(meta.review ? { review: meta.review } : {}),
        ...(meta.joints ? { joints: meta.joints } : {}),
        ...(meta.steps ? { steps: meta.steps } : {}),
        ...(preview ? { preview } : {}),
        ...(meta.triangleCount !== undefined ? { triangleCount: meta.triangleCount } : {}),
        ...(run.stderr ? { stderr: run.stderr } : {}),
      }
    },
  }
}

export type { CommandOutcome, CommandRunner }
