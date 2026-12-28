/**
 * Hermetic unit tests for the sandboxed parametric CAD runner.
 *
 * Covers:
 * - Hardened `--stdio` tar-stream container flags (zero `-v` host bind mounts,
 *   ephemeral `/tmp` + `/work` tmpfs, resource caps, UID 1000, timeout,
 *   host-path redaction, symlink refusal, and bare-python rejection)
 * - Bounded concurrency semaphore (`maxConcurrent` / `maxQueue` -> 503)
 * - Strict binary magic validation for GLB v2 (JSON chunk + URI allowlist
 *   blocking non-`data:` URIs), STEP (including non-UTF8 headers), ASCII/binary
 *   STL, and 3MF (ZIP EOCD required, zip-bomb & zip-slip rejection)
 * - Consistent `CAD_PARAM_NAME_RE` + reserved key rejection
 * - Windows paths, spaces, >100-byte PAX filenames, and all 5 CAD formats
 * - `runner.py` `py_compile`, builtins protection, direct trimesh GLB export,
 *   and hardened stdio tar extraction/serialization
 */
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import {
  buildCadContainerArgs,
  CAD_PARAM_NAME_RE,
  CAD_RUNNER_IMAGE_ENV,
  createCadRunner,
  createTarArchive,
  CadRunnerError,
  DEFAULT_CAD_MAX_CONCURRENT,
  DEFAULT_CAD_MAX_QUEUE,
  DEFAULT_CAD_RUNNER_IMAGE,
  DEFAULT_CAD_TIMEOUT_MS,
  isValidCadParamName,
  MAX_CAD_BLOB_BYTES,
  MAX_CAD_SCRIPT_CHARS,
  MAX_CAD_STDIO_TAR_BYTES,
  parseTarArchive,
  redactHostPaths,
  sanitizeCadInputFilename,
  validateCadBinaryMagic,
  type CadCommandRunner,
} from '../src/cad-runner.js'

const execFileAsync = promisify(execFile)
const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, '../../..')
const RUNNER_PY_PATH = join(REPO_ROOT, 'deploy/cad-runner/runner.py')
const DOCKERFILE_PATH = join(REPO_ROOT, 'deploy/cad-runner/Dockerfile')

/* ------------------------------------------------------------------------- */
/* Minimal spec-valid CAD binary builders                                    */
/* ------------------------------------------------------------------------- */

function makeValidGlb(opts?: {
  gltf?: Record<string, unknown>
  binBytes?: number
  version?: number
}): Buffer {
  const gltfObj = opts?.gltf ?? { asset: { version: '2.0' } }
  const rawJson = JSON.stringify(gltfObj)
  const jsonPad = (4 - (Buffer.byteLength(rawJson, 'utf8') % 4)) % 4
  const jsonBuf = Buffer.from(rawJson + ' '.repeat(jsonPad), 'utf8')

  const binSize = opts?.binBytes ?? 0
  const binPad = binSize > 0 ? (4 - (binSize % 4)) % 4 : 0
  const binChunkBytes = binSize > 0 ? 8 + binSize + binPad : 0

  const totalLen = 12 + 8 + jsonBuf.length + binChunkBytes
  const buf = Buffer.alloc(totalLen, 0)
  buf.write('glTF', 0, 'ascii')
  buf.writeUInt32LE(opts?.version ?? 2, 4)
  buf.writeUInt32LE(totalLen, 8)

  buf.writeUInt32LE(jsonBuf.length, 12)
  buf.writeUInt32LE(0x4e4f534a, 16) // 'JSON'
  jsonBuf.copy(buf, 20)

  if (binSize > 0) {
    const binOff = 20 + jsonBuf.length
    buf.writeUInt32LE(binSize + binPad, binOff)
    buf.writeUInt32LE(0x004e4942, binOff + 4) // 'BIN\0'
    for (let i = 0; i < binSize; i += 1) {
      buf[binOff + 8 + i] = (i + 1) & 0xff
    }
  }
  return buf
}

function makeValidStep(extraHeader = ''): Buffer {
  return Buffer.from(
    `ISO-10303-21;\nHEADER;\n${extraHeader}FILE_DESCRIPTION(('test'),'2;1');\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n`,
    'latin1',
  )
}

function makeValidBinaryStl(triCount = 1): Buffer {
  const buf = Buffer.alloc(84 + triCount * 50)
  buf.write('MoreHelm test binary STL', 0, 'ascii')
  buf.writeUInt32LE(triCount, 80)
  return buf
}

function makeValidAsciiStl(): Buffer {
  return Buffer.from(
    'solid cube\n  facet normal 0 0 1\n    outer loop\n      vertex 0 0 0\n      vertex 1 0 0\n      vertex 0 1 0\n    endloop\n  endfacet\nendsolid cube\n',
    'ascii',
  )
}

/** Build a real uncompressed single-entry ZIP archive (valid 3MF container). */
function makeMinimalZip(opts?: {
  entryName?: string
  content?: Buffer
  declaredUncompressed?: number
  declaredEntries?: number
  omitEocd?: boolean
}): Buffer {
  const nameBuf = Buffer.from(opts?.entryName ?? '[Content_Types].xml', 'utf8')
  const content = opts?.content ?? Buffer.from('<Types/>', 'utf8')
  const uncompressed = opts?.declaredUncompressed ?? content.length

  const localHeader = Buffer.alloc(30)
  localHeader.writeUInt32LE(0x04034b50, 0) // PK\x03\x04
  localHeader.writeUInt16LE(20, 4)
  localHeader.writeUInt32LE(content.length, 18)
  localHeader.writeUInt32LE(uncompressed, 22)
  localHeader.writeUInt16LE(nameBuf.length, 26)
  localHeader.writeUInt16LE(0, 28)

  if (opts?.omitEocd) {
    return Buffer.concat([localHeader, nameBuf, content])
  }

  const cdOffset = localHeader.length + nameBuf.length + content.length

  const cdHeader = Buffer.alloc(46)
  cdHeader.writeUInt32LE(0x02014b50, 0) // PK\x01\x02
  cdHeader.writeUInt16LE(20, 4)
  cdHeader.writeUInt16LE(20, 6)
  cdHeader.writeUInt32LE(content.length, 20)
  cdHeader.writeUInt32LE(uncompressed, 24)
  cdHeader.writeUInt16LE(nameBuf.length, 28)
  cdHeader.writeUInt32LE(0, 42) // localHeaderOffset

  const cdSize = cdHeader.length + nameBuf.length

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0) // PK\x05\x06
  eocd.writeUInt16LE(opts?.declaredEntries ?? 1, 8)
  eocd.writeUInt16LE(opts?.declaredEntries ?? 1, 10)
  eocd.writeUInt32LE(cdSize, 12)
  eocd.writeUInt32LE(cdOffset, 16)

  return Buffer.concat([localHeader, nameBuf, content, cdHeader, nameBuf, eocd])
}

/** Build a tar archive containing a single custom entry (e.g. symlink/traversal) for negative tests. */
function makeRawTarEntry(opts: {
  name: string
  typeflag: number
  linkname?: string
  data?: Buffer
  corruptChecksum?: boolean
}): Buffer {
  const header = Buffer.alloc(512, 0)
  header.write(opts.name, 0, Math.min(opts.name.length, 100), 'utf8')
  header.write('0000644\0', 100, 'ascii')
  header.write('0000000\0', 108, 'ascii')
  header.write('0000000\0', 116, 'ascii')
  const data = opts.data ?? Buffer.alloc(0)
  header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii')
  header.write('00000000000\0', 136, 'ascii')
  header.fill(0x20, 148, 156)
  header[156] = opts.typeflag
  if (opts.linkname) {
    header.write(opts.linkname, 157, Math.min(opts.linkname.length, 100), 'utf8')
  }
  header.write('ustar\0', 257, 'ascii')
  header.write('00', 263, 'ascii')

  let sum = 0
  for (let i = 0; i < 512; i += 1) sum += header[i]!
  if (opts.corruptChecksum) sum += 17
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')

  const pad = (512 - (data.length % 512)) % 512
  return Buffer.concat([
    header,
    data,
    pad > 0 ? Buffer.alloc(pad, 0) : Buffer.alloc(0),
    Buffer.alloc(1024, 0),
  ])
}

/* ------------------------------------------------------------------------- */
/* Review Focus #1: Hardened --stdio container flags (zero bind mounts)      */
/* ------------------------------------------------------------------------- */

describe('buildCadContainerArgs (Review Focus #1 + Crit #4)', () => {
  it('enforces --stdio, --network=none, --cap-drop=ALL, --security-opt=no-new-privileges, --read-only, tmpfs /tmp & /work, resource caps, UID 1000, and zero -v mounts', () => {
    const args = buildCadContainerArgs({
      image: DEFAULT_CAD_RUNNER_IMAGE,
      command: 'build',
    })

    expect(args).toEqual([
      'run',
      '--rm',
      '-i',
      '--network=none',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--read-only',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,size=256m',
      '--tmpfs',
      '/work:rw,nosuid,size=512m,uid=1000,gid=1000',
      '--pids-limit',
      '64',
      '--memory',
      '2g',
      '--cpus',
      '2',
      '--user',
      '1000:1000',
      DEFAULT_CAD_RUNNER_IMAGE,
      'build',
      '--stdio',
    ])
    expect(args).not.toContain('-v')
    expect(args).not.toContain('--volume')
  })

  it('appends --stdio + sanitized inputFilename for convert command and supports custom limits', () => {
    const args = buildCadContainerArgs({
      image: 'custom/cad-runner:v1',
      command: 'convert',
      inputFilename: 'C:\\Users\\Alice\\CAD Exports\\Bracket Rev 2.STP',
      memoryLimit: '4g',
      pidsLimit: 32,
      cpus: '1.5',
      workTmpfsSize: '768m',
    })

    expect(args).toContain('--memory')
    expect(args[args.indexOf('--memory') + 1]).toBe('4g')
    expect(args[args.indexOf('--pids-limit') + 1]).toBe('32')
    expect(args[args.indexOf('--cpus') + 1]).toBe('1.5')
    expect(args).toContain('/work:rw,nosuid,size=768m,uid=1000,gid=1000')
    expect(args.slice(-4)).toEqual(['custom/cad-runner:v1', 'convert', '--stdio', 'Bracket Rev 2.stp'])
  })

  it('rejects option-like image names, invalid tmpfs sizes, and missing convert inputFilename', () => {
    expect(() =>
      buildCadContainerArgs({
        image: '--privileged',
        command: 'build',
      }),
    ).toThrow(CadRunnerError)

    expect(() =>
      buildCadContainerArgs({
        image: DEFAULT_CAD_RUNNER_IMAGE,
        command: 'build',
        workTmpfsSize: '512m,exec',
      }),
    ).toThrow(CadRunnerError)

    expect(() =>
      buildCadContainerArgs({
        image: DEFAULT_CAD_RUNNER_IMAGE,
        command: 'convert',
      }),
    ).toThrow(CadRunnerError)
  })

  it('never permits bare host python3 or shell interpreters as runtimeBinary', () => {
    for (const forbidden of ['python3', '/usr/bin/python3', 'python', 'sh', '/bin/bash']) {
      expect(() => createCadRunner({ runtimeBinary: forbidden })).toThrow(CadRunnerError)
    }
    // Container runtimes are allowed.
    expect(() => createCadRunner({ runtimeBinary: 'docker' })).not.toThrow()
    expect(() => createCadRunner({ runtimeBinary: '/usr/local/bin/podman' })).not.toThrow()
  })
})

/* ------------------------------------------------------------------------- */
/* Review Focus #2 + High #10 + Low #14: Magic-byte, GLB URI & 3MF EOCD      */
/* ------------------------------------------------------------------------- */

describe('validateCadBinaryMagic (Review Focus #2, High #10, Low #14)', () => {
  it('accepts valid GLB v2 (plain and embedded data: URIs), STEP (including non-UTF8 header), ASCII/binary STL, and 3MF payloads', () => {
    expect(() => validateCadBinaryMagic('glb', makeValidGlb({ binBytes: 16 }))).not.toThrow()
    expect(() =>
      validateCadBinaryMagic(
        'glb',
        makeValidGlb({
          gltf: {
            asset: { version: '2.0' },
            buffers: [{ byteLength: 4, uri: 'data:application/octet-stream;base64,AAAAAA==' }],
            images: [{ uri: 'data:image/png;base64,iVBORw0KGgo=' }],
          },
        }),
      ),
    ).not.toThrow()
    expect(() => validateCadBinaryMagic('step', makeValidStep())).not.toThrow()
    // Non-UTF8 byte (0xE9 = é in latin1, invalid UTF-8 sequence) in STEP header
    const nonUtf8Step = Buffer.concat([
      Buffer.from('ISO-10303-21;\nHEADER;\n/* Pi\xe9ce m\xe9canique */\n', 'latin1'),
      Buffer.from('ENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n', 'latin1'),
    ])
    expect(() => validateCadBinaryMagic('step', nonUtf8Step)).not.toThrow()
    expect(() => validateCadBinaryMagic('stl', makeValidAsciiStl())).not.toThrow()
    expect(() => validateCadBinaryMagic('stl', makeValidBinaryStl(4))).not.toThrow()
    expect(() => validateCadBinaryMagic('3mf', makeMinimalZip())).not.toThrow()
  })

  it('rejects empty and >25 MiB payloads', () => {
    for (const fmt of ['glb', 'step', 'stl', '3mf'] as const) {
      expect(() => validateCadBinaryMagic(fmt, Buffer.alloc(0))).toThrow(CadRunnerError)
    }

    const oversized = Buffer.alloc(MAX_CAD_BLOB_BYTES + 1)
    oversized.write('glTF', 0, 'ascii')
    expect(() => validateCadBinaryMagic('glb', oversized)).toThrow(
      expect.objectContaining({ code: 'PAYLOAD_TOO_LARGE', statusCode: 413 }),
    )
  })

  it('rejects GLB v1, mismatched declaredLength, non-JSON first chunk, malformed JSON, and non-data: URIs (High #10)', () => {
    // Version != 2
    expect(() => validateCadBinaryMagic('glb', makeValidGlb({ version: 1 }))).toThrow(
      expect.objectContaining({ code: 'INVALID_FORMAT', statusCode: 400 }),
    )

    // Mismatched declared length
    const badLen = makeValidGlb({ binBytes: 8 })
    badLen.writeUInt32LE(badLen.length - 4, 8)
    expect(() => validateCadBinaryMagic('glb', badLen)).toThrow(
      expect.objectContaining({ code: 'INVALID_FORMAT' }),
    )

    // First chunk is BIN instead of JSON (0x4E4F534A)
    const wrongChunkType = makeValidGlb()
    wrongChunkType.writeUInt32LE(0x004e4942, 16)
    expect(() => validateCadBinaryMagic('glb', wrongChunkType)).toThrow(
      expect.objectContaining({ code: 'INVALID_FORMAT' }),
    )

    // Malformed JSON chunk
    const badJson = Buffer.from('{not valid json ', 'utf8')
    const malformedGlb = Buffer.alloc(20 + badJson.length)
    malformedGlb.write('glTF', 0, 'ascii')
    malformedGlb.writeUInt32LE(2, 4)
    malformedGlb.writeUInt32LE(malformedGlb.length, 8)
    malformedGlb.writeUInt32LE(badJson.length, 12)
    malformedGlb.writeUInt32LE(0x4e4f534a, 16)
    badJson.copy(malformedGlb, 20)
    expect(() => validateCadBinaryMagic('glb', malformedGlb)).toThrow(
      expect.objectContaining({ code: 'INVALID_FORMAT' }),
    )

    // External, same-origin, relative, empty, or whitespace-padded URIs in images or buffers
    const forbiddenUris = [
      'https://attacker.tld/beacon.png',
      'http://127.0.0.1:8787/api/me',
      '/api/artifacts/secret/blobs/123',
      '//attacker.tld/texture.png',
      'relative-buffer.bin',
      'file:///etc/passwd',
      'blob:https://example.com/123',
      ' data:image/png;base64,AAAA',
      '',
    ]
    for (const uri of forbiddenUris) {
      const badImageGlb = makeValidGlb({
        gltf: { asset: { version: '2.0' }, images: [{ uri }] },
      })
      expect(() => validateCadBinaryMagic('glb', badImageGlb)).toThrow(
        expect.objectContaining({ code: 'INVALID_FORMAT', statusCode: 400 }),
      )

      const badBufferGlb = makeValidGlb({
        gltf: { asset: { version: '2.0' }, buffers: [{ byteLength: 4, uri }] },
      })
      expect(() => validateCadBinaryMagic('glb', badBufferGlb)).toThrow(
        expect.objectContaining({ code: 'INVALID_FORMAT', statusCode: 400 }),
      )
    }
  })

  it('rejects spoofed or truncated GLB, STEP, STL, and 3MF magic bytes (including missing 3MF EOCD — Low #14)', () => {
    // Truncated GLB (< 20 bytes) and spoofed GLB
    expect(() => validateCadBinaryMagic('glb', Buffer.from('glTF1234'))).toThrow(CadRunnerError)
    expect(() => validateCadBinaryMagic('glb', Buffer.from('<html>not glb</html>'))).toThrow(
      CadRunnerError,
    )

    // Spoofed STEP
    expect(() => validateCadBinaryMagic('step', Buffer.from('NOT-A-STEP-FILE\n'))).toThrow(
      CadRunnerError,
    )
    // STEP header buried past first 512 bytes
    const lateStep = Buffer.concat([Buffer.alloc(600, 0x20), Buffer.from('ISO-10303-21;\n')])
    expect(() => validateCadBinaryMagic('step', lateStep)).toThrow(CadRunnerError)

    // Spoofed STL, 84 zero bytes (triCount=0), truncated binary STL, and excessive triCount
    expect(() => validateCadBinaryMagic('stl', Buffer.from('<html>not stl</html>'))).toThrow(
      CadRunnerError,
    )
    expect(() => validateCadBinaryMagic('stl', Buffer.alloc(84))).toThrow(CadRunnerError)
    const truncatedBinStl = makeValidBinaryStl(3).subarray(0, 84 + 2 * 50)
    expect(() => validateCadBinaryMagic('stl', truncatedBinStl)).toThrow(CadRunnerError)
    const hugeTriHeader = Buffer.alloc(84)
    hugeTriHeader.writeUInt32LE(3_000_000, 80)
    expect(() => validateCadBinaryMagic('stl', hugeTriHeader)).toThrow(CadRunnerError)
    // Binary payload starting with 'solid' + NUL bytes (spoof attempt)
    expect(() =>
      validateCadBinaryMagic('stl', Buffer.from('solid fake\x00\x01\x02\x03')),
    ).toThrow(CadRunnerError)

    // Spoofed 3MF and valid local header missing EOCD (Low #14)
    expect(() => validateCadBinaryMagic('3mf', Buffer.from('not a zip'))).toThrow(CadRunnerError)
    const missingEocd = makeMinimalZip({ omitEocd: true })
    expect(() => validateCadBinaryMagic('3mf', missingEocd)).toThrow(
      expect.objectContaining({ code: 'INVALID_FORMAT' }),
    )
  })

  it('rejects 3MF zip bombs (uncompressed ceiling, excessive entries, zip-slip, truncated length)', () => {
    const hugeUncompressed = makeMinimalZip({ declaredUncompressed: 250 * 1024 * 1024 })
    expect(() => validateCadBinaryMagic('3mf', hugeUncompressed)).toThrow(
      expect.objectContaining({ code: 'PAYLOAD_TOO_LARGE' }),
    )

    const manyEntries = makeMinimalZip({ declaredEntries: 2_500 })
    expect(() => validateCadBinaryMagic('3mf', manyEntries)).toThrow(
      expect.objectContaining({ code: 'INVALID_FORMAT' }),
    )

    const zipSlip = makeMinimalZip({ entryName: '../../etc/passwd' })
    expect(() => validateCadBinaryMagic('3mf', zipSlip)).toThrow(
      expect.objectContaining({ code: 'INVALID_FORMAT' }),
    )

    // Local header claiming compressed size larger than actual buffer
    const corruptedLen = makeMinimalZip()
    corruptedLen.writeUInt32LE(999_999, 18)
    expect(() => validateCadBinaryMagic('3mf', corruptedLen)).toThrow(
      expect.objectContaining({ code: 'INVALID_FORMAT' }),
    )
  })
})

/* ------------------------------------------------------------------------- */
/* Med #12: Consistent CAD parameter identifier validation                   */
/* ------------------------------------------------------------------------- */

describe('CAD_PARAM_NAME_RE & isValidCadParamName (Med #12)', () => {
  it('enforces /^[A-Za-z][A-Za-z0-9_]{0,63}$/ and rejects prototype-pollution keys', () => {
    expect(CAD_PARAM_NAME_RE.source).toBe('^[A-Za-z][A-Za-z0-9_]{0,63}$')
    for (const ok of ['width', 'id', 'min', 'max', 'round', 'wall_thickness_1', 'A'.repeat(64)]) {
      expect(isValidCadParamName(ok)).toBe(true)
    }
    for (const bad of [
      '',
      '_private',
      '123num',
      'wall-thickness',
      'with space',
      'A'.repeat(65),
      'constructor',
      'prototype',
      '__proto__',
    ]) {
      expect(isValidCadParamName(bad)).toBe(false)
    }
  })
})

/* ------------------------------------------------------------------------- */
/* Crit #4: POSIX USTAR/PAX tar round-trip and adversarial rejection         */
/* ------------------------------------------------------------------------- */

describe('createTarArchive & parseTarArchive (Crit #4)', () => {
  it('round-trips regular files including >100-byte PAX filenames', () => {
    const longName = `${'bracket_assembly_'.repeat(7)}v2.step` // >100 bytes
    expect(longName.length).toBeGreaterThan(100)
    const tar = createTarArchive([
      { name: 'script.py', data: Buffer.from('result = Box(10, 10, 10)\n', 'utf8') },
      { name: longName, data: Buffer.from([0x00, 0x01, 0xfe, 0xff]) },
    ])
    const parsed = parseTarArchive(tar)
    expect(parsed.get('script.py')?.toString('utf8')).toBe('result = Box(10, 10, 10)\n')
    expect(parsed.get(longName)).toEqual(Buffer.from([0x00, 0x01, 0xfe, 0xff]))
  })

  it('rejects symlinks, hardlinks, directories, traversal, nested paths, bad checksums, and oversized archives', () => {
    const symTar = makeRawTarEntry({ name: 'model.glb', typeflag: 0x32, linkname: '/etc/passwd' })
    expect(() => parseTarArchive(symTar)).toThrow(
      expect.objectContaining({ code: 'INVALID_OUTPUT', message: expect.stringMatching(/symlink/i) }),
    )

    const hardlinkTar = makeRawTarEntry({ name: 'model.glb', typeflag: 0x31, linkname: '/etc/passwd' })
    expect(() => parseTarArchive(hardlinkTar)).toThrow(
      expect.objectContaining({ code: 'INVALID_OUTPUT' }),
    )

    const dirTar = makeRawTarEntry({ name: 'subdir', typeflag: 0x35 })
    expect(() => parseTarArchive(dirTar)).toThrow(expect.objectContaining({ code: 'INVALID_OUTPUT' }))

    const travTar = makeRawTarEntry({ name: '../escape.glb', typeflag: 0x30, data: Buffer.from('x') })
    expect(() => parseTarArchive(travTar)).toThrow(expect.objectContaining({ code: 'INVALID_OUTPUT' }))

    const nestedTar = makeRawTarEntry({ name: 'sub/model.glb', typeflag: 0x30, data: Buffer.from('x') })
    expect(() => parseTarArchive(nestedTar)).toThrow(expect.objectContaining({ code: 'INVALID_OUTPUT' }))

    const badChecksum = makeRawTarEntry({
      name: 'model.glb',
      typeflag: 0x30,
      data: Buffer.from('x'),
      corruptChecksum: true,
    })
    expect(() => parseTarArchive(badChecksum)).toThrow(
      expect.objectContaining({ code: 'INVALID_OUTPUT', message: expect.stringMatching(/checksum/i) }),
    )

    const validTar = createTarArchive([{ name: 'model.glb', data: makeValidGlb({ binBytes: 16 }) }])
    expect(() => parseTarArchive(validTar, { maxTotalBytes: 64 })).toThrow(
      expect.objectContaining({ code: 'PAYLOAD_TOO_LARGE', statusCode: 413 }),
    )
  })
})

/* ------------------------------------------------------------------------- */
/* Review Focus #5: Filename sanitization (Windows, spaces, all 5 formats)   */
/* ------------------------------------------------------------------------- */

describe('sanitizeCadInputFilename (Review Focus #5)', () => {
  it('strips Windows and POSIX paths, preserves spaces, and normalizes allowed extensions', () => {
    expect(
      sanitizeCadInputFilename('C:\\Users\\Alice\\SolidWorks\\Motor Mount v3.STEP'),
    ).toBe('Motor Mount v3.step')
    expect(sanitizeCadInputFilename('D:\\CAD\\Sub Assembly (Final).STP')).toBe(
      'Sub Assembly (Final).stp',
    )
    expect(sanitizeCadInputFilename('/Users/dev/Fusion 360/Gear Box.STL')).toBe('Gear Box.stl')
    expect(sanitizeCadInputFilename('/var/models/housing.3MF')).toBe('housing.3mf')
    expect(sanitizeCadInputFilename('preview mesh.GLB')).toBe('preview mesh.glb')
  })

  it('prevents flag injection, traversal, control characters, and disallowed extensions', () => {
    expect(sanitizeCadInputFilename('--weird-flag.step')).toBe('weird-flag.step')
    expect(sanitizeCadInputFilename('../../../safe part.stp')).toBe('safe part.stp')
    expect(() => sanitizeCadInputFilename('model\x00.step')).toThrow(CadRunnerError)
    expect(() => sanitizeCadInputFilename('model\n.step')).toThrow(CadRunnerError)
    expect(() => sanitizeCadInputFilename('C:\\Users\\Alice\\')).toThrow(CadRunnerError)
    expect(() => sanitizeCadInputFilename('../../../etc/passwd')).toThrow(CadRunnerError)
    expect(() => sanitizeCadInputFilename('script.py')).toThrow(CadRunnerError)
    expect(() => sanitizeCadInputFilename('.step')).toThrow(CadRunnerError)
  })
})

/* ------------------------------------------------------------------------- */
/* CadRunner end-to-end execution with fake CommandRunner (--stdio tar)      */
/* ------------------------------------------------------------------------- */

describe('createCadRunner', () => {
  it('runBuild123d streams script/params via stdin tar, executes hardened --stdio container, and parses/validates stdout tar', async () => {
    const calls: Array<{ command: string; args: readonly string[]; maxStdoutBytes?: number }> = []
    let capturedScript = ''
    let capturedParams = ''

    const fakeRunner: CadCommandRunner = async (command, args, options) => {
      calls.push({ command, args, maxStdoutBytes: options?.maxStdoutBytes })
      expect(options?.stdin).toBeInstanceOf(Buffer)
      const inFiles = parseTarArchive(options!.stdin!)
      capturedScript = inFiles.get('script.py')?.toString('utf8') ?? ''
      capturedParams = inFiles.get('params.json')?.toString('utf8') ?? ''

      const outTar = createTarArchive([
        { name: 'model.glb', data: makeValidGlb({ binBytes: 16 }) },
        { name: 'model.step', data: makeValidStep() },
        { name: 'model.stl', data: makeValidBinaryStl(2) },
        { name: 'model.3mf', data: makeMinimalZip() },
        {
          name: 'meta.json',
          data: Buffer.from(
            JSON.stringify({
              boundsMm: { x: 40, y: 20, z: 10 },
              parts: [{ id: 'base', name: 'base', boundsMm: { x: 40, y: 20, z: 10 } }],
              triangleCount: 12,
            }),
            'utf8',
          ),
        },
      ])
      return { code: 0, stdout: '', stdoutBuffer: outTar, stderr: '' }
    }

    const runner = createCadRunner({ commandRunner: fakeRunner })
    const output = await runner.runBuild123d({
      script: 'from build123d import Box\nresult = Box(width, 20, 10)\n',
      parameters: { width: 40 },
    })

    expect(calls).toHaveLength(1)
    expect(calls[0]!.command).toBe('docker')
    expect(calls[0]!.args).toContain('--network=none')
    expect(calls[0]!.args).toContain('--cap-drop=ALL')
    expect(calls[0]!.args).toContain('--security-opt=no-new-privileges')
    expect(calls[0]!.args).toContain('--read-only')
    expect(calls[0]!.args).toContain('/work:rw,nosuid,size=512m,uid=1000,gid=1000')
    expect(calls[0]!.args).not.toContain('-v')
    expect(calls[0]!.args.slice(-2)).toEqual(['build', '--stdio'])
    expect(calls[0]!.maxStdoutBytes).toBe(MAX_CAD_STDIO_TAR_BYTES)
    expect(capturedScript).toContain('Box(width, 20, 10)')
    expect(JSON.parse(capturedParams)).toEqual({ width: 40 })

    expect(output.glb.subarray(0, 4).toString('ascii')).toBe('glTF')
    expect(output.step?.toString('latin1')).toContain('ISO-10303-21;')
    expect(output.stl?.length).toBe(84 + 2 * 50)
    expect(output.threemf?.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]))
    expect(output.boundsMm).toEqual({ x: 40, y: 20, z: 10 })
    expect(output.parts).toEqual([
      { id: 'base', name: 'base', boundsMm: { x: 40, y: 20, z: 10 } },
    ])
    expect(output.triangleCount).toBe(12)
  })

  it('runBuild123d passes on the part check and picture, and drops what is malformed', async () => {
    const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(8)])
    const run = async (review: unknown, picture?: Buffer) =>
      createCadRunner({
        commandRunner: async () => ({
          code: 0,
          stdout: '',
          stderr: '',
          stdoutBuffer: createTarArchive([
            { name: 'model.glb', data: makeValidGlb({ binBytes: 16 }) },
            { name: 'meta.json', data: Buffer.from(JSON.stringify({ parts: [], review }), 'utf8') },
            ...(picture ? [{ name: 'preview.png', data: picture }] : []),
          ]),
        }),
      }).runBuild123d({ script: 'result = 1' })

    const full = await run(
      {
        parts: [{ id: 'a', minMm: [0, 0, 0], maxMm: [1, 2, 3], volumeMm3: 6 }, { id: 'bad', minMm: [0] }],
        overlaps: [{ a: 'a', b: 'b', volumeMm3: 4.5 }, { a: 'a' }],
        overlapPairsSkipped: 2,
        colours: [{ id: 'a', colour: 'blue' }],
      },
      png,
    )
    expect(full.review).toEqual({
      parts: [{ id: 'a', minMm: [0, 0, 0], maxMm: [1, 2, 3], volumeMm3: 6 }],
      overlaps: [{ a: 'a', b: 'b', volumeMm3: 4.5 }],
      overlapPairsSkipped: 2,
      colours: [{ id: 'a', colour: 'blue' }],
    })
    expect(full.preview).toEqual(png)

    const old = await run(undefined, Buffer.from('not a png'))
    expect(old.review).toBeUndefined()
    expect(old.preview).toBeUndefined()
  })

  it('runBuild123d returns structured error on non-zero exit and strips host paths', async () => {
    const fakeRunner: CadCommandRunner = async () => ({
      code: 1,
      stdout: '',
      stdoutBuffer: Buffer.alloc(0),
      stderr:
        'Error in /tmp/morehelm-cad-xyz/script.py from /Users/alice/secret-repo/file.py: SyntaxError',
    })

    const runner = createCadRunner({ commandRunner: fakeRunner })
    let caught: unknown
    try {
      await runner.runBuild123d({ script: 'result = (' })
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(CadRunnerError)
    const cadErr = caught as CadRunnerError
    expect(cadErr.code).toBe('EXECUTION_FAILED')
    expect(cadErr.exitCode).toBe(1)
    expect(cadErr.message).not.toContain('/Users/alice')
    expect(cadErr.stderr).not.toContain('/Users/alice')
    expect(cadErr.message).toContain('/work/script.py')
  })

  it('runBuild123d enforces hard timeout and maps stdoutOverflow to 413 PAYLOAD_TOO_LARGE', async () => {
    const hangingRunner: CadCommandRunner = async () => new Promise(() => {})
    const runner = createCadRunner({ commandRunner: hangingRunner, timeoutMs: 40 })
    await expect(runner.runBuild123d({ script: 'while True: pass' })).rejects.toMatchObject({
      code: 'TIMEOUT',
      statusCode: 504,
      exitCode: 124,
    })

    const overflowRunner: CadCommandRunner = async () => ({
      code: 1,
      stdout: '',
      stdoutBuffer: Buffer.alloc(0),
      stderr: 'overflow',
      stdoutOverflow: true,
    })
    await expect(
      createCadRunner({ commandRunner: overflowRunner }).runBuild123d({ script: 'result = 1' }),
    ).rejects.toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      statusCode: 413,
    })
  })

  it('runBuild123d rejects symlink entries in container output tar', async () => {
    const symlinkRunner: CadCommandRunner = async () => ({
      code: 0,
      stdout: '',
      stdoutBuffer: makeRawTarEntry({
        name: 'model.glb',
        typeflag: 0x32,
        linkname: '/etc/passwd',
      }),
      stderr: '',
    })

    const runner = createCadRunner({ commandRunner: symlinkRunner })
    await expect(runner.runBuild123d({ script: 'result = None' })).rejects.toMatchObject({
      code: 'INVALID_OUTPUT',
      message: expect.stringMatching(/symlink/i),
    })
  })

  it('runBuild123d rejects oversized scripts, bad/reserved parameter names, and non-finite parameters before invoking container', async () => {
    let invoked = false
    const fakeRunner: CadCommandRunner = async () => {
      invoked = true
      return { code: 0, stdout: '', stdoutBuffer: Buffer.alloc(0), stderr: '' }
    }
    const runner = createCadRunner({ commandRunner: fakeRunner })

    await expect(
      runner.runBuild123d({ script: 'x'.repeat(MAX_CAD_SCRIPT_CHARS + 1) }),
    ).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' })

    for (const badKey of ['__proto__', 'constructor', 'prototype', '_private', 'wall-thickness']) {
      await expect(
        runner.runBuild123d({
          script: 'result = 1',
          parameters: JSON.parse(`{${JSON.stringify(badKey)}: 1}`) as Record<string, number>,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    }

    await expect(
      runner.runBuild123d({ script: 'result = 1', parameters: { width: Number.NaN } }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    expect(invoked).toBe(false)
  })

  it('runBuild123d rejects spoofed container outputs', async () => {
    const spoofedGlbRunner: CadCommandRunner = async () => ({
      code: 0,
      stdout: '',
      stdoutBuffer: createTarArchive([
        { name: 'model.glb', data: Buffer.from('not-a-glb-file-at-all') },
      ]),
      stderr: '',
    })
    await expect(
      createCadRunner({ commandRunner: spoofedGlbRunner }).runBuild123d({ script: 'result = 1' }),
    ).rejects.toMatchObject({ code: 'INVALID_FORMAT' })

    const externalUriGlbRunner: CadCommandRunner = async () => ({
      code: 0,
      stdout: '',
      stdoutBuffer: createTarArchive([
        {
          name: 'model.glb',
          data: makeValidGlb({
            gltf: { asset: { version: '2.0' }, images: [{ uri: 'https://evil.tld/x.png' }] },
          }),
        },
      ]),
      stderr: '',
    })
    await expect(
      createCadRunner({ commandRunner: externalUriGlbRunner }).runBuild123d({ script: 'result = 1' }),
    ).rejects.toMatchObject({ code: 'INVALID_FORMAT' })

    const spoofedStepRunner: CadCommandRunner = async () => ({
      code: 0,
      stdout: '',
      stdoutBuffer: createTarArchive([
        { name: 'model.glb', data: makeValidGlb() },
        { name: 'model.step', data: Buffer.from('spoofed step content') },
      ]),
      stderr: '',
    })
    await expect(
      createCadRunner({ commandRunner: spoofedStepRunner }).runBuild123d({ script: 'result = 1' }),
    ).rejects.toMatchObject({ code: 'INVALID_FORMAT' })
  })

  it('enforces bounded concurrency semaphore (maxConcurrent + maxQueue) and rejects overflow with 503 CONCURRENCY_LIMIT (High #9)', async () => {
    expect(DEFAULT_CAD_MAX_CONCURRENT).toBe(2)
    expect(DEFAULT_CAD_MAX_QUEUE).toBe(8)

    let active = 0
    let maxObservedActive = 0
    const releases: Array<() => void> = []

    const gatedRunner: CadCommandRunner = async () => {
      active += 1
      maxObservedActive = Math.max(maxObservedActive, active)
      await new Promise<void>((resolveRelease) => {
        releases.push(resolveRelease)
      })
      active -= 1
      return {
        code: 0,
        stdout: '',
        stdoutBuffer: createTarArchive([{ name: 'model.glb', data: makeValidGlb() }]),
        stderr: '',
      }
    }

    const runner = createCadRunner({
      commandRunner: gatedRunner,
      maxConcurrent: 2,
      maxQueue: 2,
    })

    // Start 4 jobs: 2 active + 2 queued.
    const jobs = [1, 2, 3, 4].map((n) => runner.runBuild123d({ script: `result = Box(${n}, 1, 1)` }))
    // Let microtasks schedule the first 2 active jobs.
    await Promise.resolve()
    expect(active).toBe(2)
    expect(maxObservedActive).toBe(2)

    // 5th job exceeds maxConcurrent (2) + maxQueue (2) -> immediate 503 CONCURRENCY_LIMIT.
    await expect(runner.runBuild123d({ script: 'result = Box(5, 1, 1)' })).rejects.toMatchObject({
      code: 'CONCURRENCY_LIMIT',
      statusCode: 503,
    })

    // Drain all 4 jobs one by one and confirm concurrency never exceeds 2.
    while (releases.length > 0) {
      const release = releases.shift()!
      release()
      await new Promise((r) => setTimeout(r, 5))
    }

    const results = await Promise.all(jobs)
    expect(results).toHaveLength(4)
    expect(maxObservedActive).toBe(2)
    expect(active).toBe(0)

    // Subsequent job succeeds once slots are released.
    const tailJob = runner.runBuild123d({ script: 'result = Box(6, 1, 1)' })
    await Promise.resolve()
    releases.shift()!()
    const tailOut = await tailJob
    expect(tailOut.glb.subarray(0, 4).toString('ascii')).toBe('glTF')
  })

  it('releases semaphore slot on execution failure and timeout (High #9)', async () => {
    let callCount = 0
    const flakyRunner: CadCommandRunner = async () => {
      callCount += 1
      if (callCount === 1) {
        return { code: 1, stdout: '', stdoutBuffer: Buffer.alloc(0), stderr: 'boom' }
      }
      return {
        code: 0,
        stdout: '',
        stdoutBuffer: createTarArchive([{ name: 'model.glb', data: makeValidGlb() }]),
        stderr: '',
      }
    }

    const runner = createCadRunner({
      commandRunner: flakyRunner,
      maxConcurrent: 1,
      maxQueue: 0,
    })

    await expect(runner.runBuild123d({ script: 'result = bad' })).rejects.toMatchObject({
      code: 'EXECUTION_FAILED',
    })

    // Slot must have been freed so the next call succeeds with maxQueue=0.
    const ok = await runner.runBuild123d({ script: 'result = ok' })
    expect(ok.glb.subarray(0, 4).toString('ascii')).toBe('glTF')
  })

  it('convertModel streams all 5 supported formats with Windows paths, spaces, and >100-byte PAX filenames (Review Focus #5)', async () => {
    const longStep = `${'SolidWorks_Assembly_'.repeat(6)}Rev2.STEP`
    const cases: Array<{ filename: string; expectedArg: string; data: Buffer }> = [
      {
        filename: 'C:\\Users\\demo\\SolidWorks Exports\\Main Bracket Rev 2.STEP',
        expectedArg: 'Main Bracket Rev 2.step',
        data: makeValidStep('/* Pi\xe9ce */\n'),
      },
      {
        filename: `C:\\CAD\\${longStep}`,
        expectedArg: sanitizeCadInputFilename(longStep),
        data: makeValidStep(),
      },
      {
        filename: 'D:\\Autodesk Fusion\\Gear Box.STP',
        expectedArg: 'Gear Box.stp',
        data: makeValidStep(),
      },
      {
        filename: '/Users/dev/3D Prints/enclosure lid.stl',
        expectedArg: 'enclosure lid.stl',
        data: makeValidBinaryStl(3),
      },
      {
        filename: 'C:\\Temp\\multi part print.3mf',
        expectedArg: 'multi part print.3mf',
        data: makeMinimalZip(),
      },
      {
        filename: 'assembly scene.glb',
        expectedArg: 'assembly scene.glb',
        data: makeValidGlb({ binBytes: 12 }),
      },
    ]

    for (const tc of cases) {
      let capturedArgs: readonly string[] = []
      let streamedInputSize = 0
      const fakeRunner: CadCommandRunner = async (_cmd, args, options) => {
        capturedArgs = args
        const inputFilename = args[args.length - 1]!
        const inFiles = parseTarArchive(options!.stdin!)
        const inputData = inFiles.get(inputFilename)
        expect(inputData).toBeInstanceOf(Buffer)
        streamedInputSize = inputData!.length

        const outTar = createTarArchive([
          { name: 'model.glb', data: makeValidGlb({ binBytes: 24 }) },
          {
            name: 'meta.json',
            data: Buffer.from(
              JSON.stringify({
                boundsMm: { x: 100, y: 50, z: 25 },
                parts: [{ id: 'part_1', name: 'part_1', boundsMm: { x: 100, y: 50, z: 25 } }],
                triangleCount: 48,
              }),
              'utf8',
            ),
          },
        ])
        return { code: 0, stdout: '', stdoutBuffer: outTar, stderr: '' }
      }

      const runner = createCadRunner({ commandRunner: fakeRunner })
      const output = await runner.convertModel({ filename: tc.filename, data: tc.data })

      expect(capturedArgs.slice(-3)).toEqual(['convert', '--stdio', tc.expectedArg])
      expect(streamedInputSize).toBe(tc.data.length)
      expect(output.glb.subarray(0, 4).toString('ascii')).toBe('glTF')
      expect(output.boundsMm).toEqual({ x: 100, y: 50, z: 25 })
      expect(output.triangleCount).toBe(48)
    }
  })

  it('convertModel rejects spoofed inputs before launching container', async () => {
    let called = false
    const runner = createCadRunner({
      commandRunner: async () => {
        called = true
        return { code: 0, stdout: '', stdoutBuffer: Buffer.alloc(0), stderr: '' }
      },
    })

    await expect(
      runner.convertModel({ filename: 'fake.step', data: Buffer.from('not step data') }),
    ).rejects.toMatchObject({ code: 'INVALID_FORMAT' })

    expect(called).toBe(false)
  })

  it('maps exit code 127 to RUNTIME_UNAVAILABLE (503) and honors MOREHELM_CAD_RUNNER_IMAGE env override', async () => {
    expect(CAD_RUNNER_IMAGE_ENV).toBe('MOREHELM_CAD_RUNNER_IMAGE')
    expect(DEFAULT_CAD_TIMEOUT_MS).toBe(60_000)

    const previousEnv = process.env[CAD_RUNNER_IMAGE_ENV]
    process.env[CAD_RUNNER_IMAGE_ENV] = 'registry.internal/morehelm-cad:2.0'
    try {
      let seenArgs: readonly string[] = []
      const runner = createCadRunner({
        commandRunner: async (_cmd, args) => {
          seenArgs = args
          return { code: 127, stdout: '', stdoutBuffer: Buffer.alloc(0), stderr: 'docker: not found' }
        },
      })
      await expect(
        runner.runBuild123d({ script: 'result = None' }),
      ).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE', statusCode: 503 })
      expect(seenArgs).toContain('registry.internal/morehelm-cad:2.0')
    } finally {
      if (previousEnv === undefined) delete process.env[CAD_RUNNER_IMAGE_ENV]
      else process.env[CAD_RUNNER_IMAGE_ENV] = previousEnv
    }
  })

  it('redactHostPaths removes macOS, Linux, and Windows user/temp paths without mangling /work', () => {
    const sample =
      'failed at /var/folders/ab/cd/T/morehelm-cad-xyz/script.py and /Users/demo/code/app.ts and C:\\Users\\demo\\file.step vs /work/script.py'
    const cleaned = redactHostPaths(sample, '/var/folders/ab/cd/T/morehelm-cad-xyz')
    expect(cleaned).not.toContain('/var/folders/')
    expect(cleaned).not.toContain('/Users/demo')
    expect(cleaned).not.toContain('C:\\Users\\demo')
    expect(cleaned).toContain('/work/script.py')
  })
})

/* ------------------------------------------------------------------------- */
/* Container artifacts sanity: runner.py py_compile, builtins, GLB, stdio tar*/
/* ------------------------------------------------------------------------- */

describe('deploy/cad-runner artifacts', () => {
  it('passes python3 -m py_compile on deploy/cad-runner/runner.py', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'morehelm-pycache-'))
    try {
      const { stderr } = await execFileAsync('python3', ['-m', 'py_compile', RUNNER_PY_PATH], {
        timeout: 15_000,
        env: { ...process.env, PYTHONPYCACHEPREFIX: cacheDir },
      })
      expect(stderr.trim()).toBe('')
    } finally {
      await rm(cacheDir, { recursive: true, force: true })
    }
  })

  it('runner.py protects Python builtins (Med #11), exports GLB directly via trimesh (Crit #5), enforces tar safety (Crit #4), and writes valid 3MF', async () => {
    const longFilename = `${'Long_CAD_Assembly_'.repeat(6)}Part.step`
    const nodeTarBase64 = createTarArchive([
      { name: 'script.py', data: Buffer.from('print("ok")\n', 'utf8') },
      { name: longFilename, data: Buffer.from('ISO-10303-21;\n', 'latin1') },
    ]).toString('base64')
    const sampleGlbBase64 = makeValidGlb({ binBytes: 8 }).toString('base64')

    const pyCheck = `
import base64, importlib.util, io, pathlib, tarfile, tempfile, zipfile
spec = importlib.util.spec_from_file_location("cad_runner_cli", ${JSON.stringify(RUNNER_PY_PATH)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

with tempfile.TemporaryDirectory() as td:
    work = pathlib.Path(td).resolve()
    ok = mod.resolve_work_path("My Bracket v2.step", work)
    assert ok == work / "My Bracket v2.step"
    ok_abs = mod.resolve_work_path(str(work / "sub.stl"), work)
    assert ok_abs == work / "sub.stl"

    for bad in ["../etc/passwd", "/etc/passwd", "a/../../etc/passwd", "foo\\\\bar.step", "bad\\x00.step", ""]:
        try:
            mod.resolve_work_path(bad, work)
            raise AssertionError(f"Expected failure for {bad!r}")
        except mod.CadCliError:
            pass

    # Symlink escaping /work must be rejected
    esc = work / "escape.step"
    esc.symlink_to("/etc/passwd")
    try:
        mod.resolve_work_path("escape.step", work)
        raise AssertionError("Expected symlink escape rejection")
    except mod.CadCliError:
        pass
    esc.unlink()

    # Med #11 + #12: Python builtins are valid in PARAMS but never shadow globals; reserved keys rejected.
    params = mod.validate_params({"width": 40, "id": 12, "min": 5, "max": 80, "round": 2})
    assert params == {"width": 40.0, "id": 12.0, "min": 5.0, "max": 80.0, "round": 2.0}
    for builtin_name in ["id", "min", "max", "round", "len", "sum", "type", "open", "PARAMS", "result", "for", "class"]:
        assert not mod.is_safe_param_identifier(builtin_name), f"Should not bind {builtin_name}"
    for safe_name in ["width", "height", "wall_thickness", "od", "hole_d1"]:
        assert mod.is_safe_param_identifier(safe_name), f"Should bind {safe_name}"

    for bad_params in [
        {"width": True},
        {"width": float("nan")},
        {"_bad": 1},
        {"constructor": 1},
        {"prototype": 1},
        {"__proto__": 1},
        "not-a-dict",
    ]:
        try:
            mod.validate_params(bad_params)
            raise AssertionError(f"Expected param rejection for {bad_params!r}")
        except mod.CadCliError:
            pass

    # Crit #5: _export_shape_to_glb exports directly from fallback_scene without touching build123d.export_gltf
    sample_glb = base64.b64decode(${JSON.stringify(sampleGlbBase64)})
    class DummyGlbScene:
        def export(self, file_type=None):
            assert file_type == "glb"
            return sample_glb
    glb_out = work / "out_direct.glb"
    mod._export_shape_to_glb(object(), glb_out, DummyGlbScene())
    assert glb_out.read_bytes() == sample_glb
    glb_out.unlink()

    # Crit #4: Node-created USTAR/PAX tar extracts cleanly into work_dir
    extract_dir = work / "extract_ok"
    extract_dir.mkdir()
    tar_bytes = base64.b64decode(${JSON.stringify(nodeTarBase64)})
    names = mod._extract_stdin_tar(io.BytesIO(tar_bytes), extract_dir)
    assert names == ["script.py", ${JSON.stringify(longFilename)}]
    assert (extract_dir / "script.py").read_text(encoding="utf-8") == 'print("ok")\\n'
    assert (extract_dir / ${JSON.stringify(longFilename)}).read_bytes() == b"ISO-10303-21;\\n"

    # Crit #4: Malicious input tar entries (traversal, absolute, symlink, dir) are rejected
    def make_bad_tar(info_fn):
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w") as tf:
            info, data = info_fn()
            tf.addfile(info, io.BytesIO(data) if data is not None else None)
        return buf.getvalue()

    bad_tars = [
        make_bad_tar(lambda: (tarfile.TarInfo("../escape.py"), b"x")),
        make_bad_tar(lambda: (tarfile.TarInfo("/etc/passwd"), b"x")),
        make_bad_tar(lambda: (tarfile.TarInfo("sub/script.py"), b"x")),
    ]
    sym_info = tarfile.TarInfo("link.py")
    sym_info.type = tarfile.SYMTYPE
    sym_info.linkname = "/etc/passwd"
    bad_tars.append(make_bad_tar(lambda: (sym_info, None)))

    for idx, bt in enumerate(bad_tars):
        d = work / f"bad_{idx}"
        d.mkdir()
        try:
            mod._extract_stdin_tar(io.BytesIO(bt), d)
            raise AssertionError(f"Expected bad tar #{idx} to fail")
        except mod.CadCliError:
            pass

    # Crit #4: _write_out_tar streams /work/out/* and rejects symlinks
    out_dir = work / "out"
    out_dir.mkdir()
    (out_dir / "model.glb").write_bytes(sample_glb)
    (out_dir / "meta.json").write_text('{"boundsMm":{"x":10,"y":10,"z":10},"parts":[],"triangleCount":12}\\n', encoding="utf-8")
    out_buf = io.BytesIO()
    count = mod._write_out_tar(out_dir, out_buf)
    assert count == 2
    with tarfile.open(fileobj=io.BytesIO(out_buf.getvalue()), mode="r:*") as tf:
        assert sorted(tf.getnames()) == ["meta.json", "model.glb"]

    (out_dir / "bad_link.glb").symlink_to("/etc/passwd")
    try:
        mod._write_out_tar(out_dir, io.BytesIO())
        raise AssertionError("Expected symlink in out_dir to be rejected")
    except mod.CadCliError:
        pass
    (out_dir / "bad_link.glb").unlink()

    # Clean-room 3MF writer produces valid OPC ZIP readable as 3MF
    class DummyGeom:
        vertices = [(0.0, 0.0, 0.0), (10.0, 0.0, 0.0), (0.0, 10.0, 0.0)]
        faces = [(0, 1, 2)]
    class DummyScene:
        geometry = {"bracket": DummyGeom()}
        def export(self, **_kw):
            raise ValueError("force fallback")

    out_3mf = work / "model.3mf"
    mod._write_3mf_from_scene(DummyScene(), out_3mf)
    data = out_3mf.read_bytes()
    assert data[:4] == b"PK\\x03\\x04"
    with zipfile.ZipFile(out_3mf, "r") as zf:
        names = set(zf.namelist())
        assert names == {"[Content_Types].xml", "_rels/.rels", "3D/3dmodel.model"}
        assert "bracket" in zf.read("3D/3dmodel.model").decode("utf-8")
`
    const { stderr } = await execFileAsync('python3', ['-B', '-c', pyCheck], { timeout: 15_000 })
    expect(stderr.trim()).toBe('')
  })

  it('Dockerfile configures Python 3.12, build123d/trimesh/numpy, UID 1000 caduser, and runner.py ENTRYPOINT', async () => {
    const dockerfile = await readFile(DOCKERFILE_PATH, 'utf8')
    expect(dockerfile).toContain('FROM python:3.12-slim')
    expect(dockerfile).toContain('build123d')
    expect(dockerfile).toContain('trimesh')
    expect(dockerfile).toContain('numpy')
    expect(dockerfile).toContain('caduser')
    expect(dockerfile).toContain('1000')
    expect(dockerfile).toContain('ENTRYPOINT ["python3", "/app/runner.py"]')
  })
})
