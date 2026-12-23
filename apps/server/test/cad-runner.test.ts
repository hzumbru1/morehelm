/**
 * Hermetic unit tests for the sandboxed parametric CAD runner (Plan 2 Task 2).
 *
 * Covers Review Focus #1 (hardened container flags, resource caps, timeout,
 * host-path redaction, symlink escape guard, and bare-python rejection),
 * Review Focus #2 (magic-byte validation for GLB/STEP/STL/3MF, zip-bomb &
 * corrupt length rejection, and >25 MiB caps), Review Focus #5 (Windows paths,
 * spaces, non-UTF8 STEP headers, and .step/.stp/.stl/.3mf/.glb support), plus
 * `py_compile` verification of `deploy/cad-runner/runner.py`.
 */
import { execFile } from 'node:child_process'
import { access, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import {
  buildCadContainerArgs,
  CAD_RUNNER_IMAGE_ENV,
  createCadRunner,
  CadRunnerError,
  DEFAULT_CAD_RUNNER_IMAGE,
  DEFAULT_CAD_TIMEOUT_MS,
  MAX_CAD_BLOB_BYTES,
  MAX_CAD_SCRIPT_CHARS,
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

function makeValidGlb(extraBytes = 8): Buffer {
  const totalLen = 12 + extraBytes
  const buf = Buffer.alloc(totalLen)
  buf.write('glTF', 0, 'ascii')
  buf.writeUInt32LE(2, 4) // glTF v2
  buf.writeUInt32LE(totalLen, 8)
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
  buf.write('Overseeker test binary STL', 0, 'ascii')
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

function extractMountedWorkDir(args: readonly string[]): string {
  const vIdx = args.indexOf('-v')
  if (vIdx < 0 || !args[vIdx + 1]) throw new Error('missing -v mount arg')
  const mountSpec = args[vIdx + 1]!
  const suffix = ':/work:rw'
  if (!mountSpec.endsWith(suffix)) throw new Error(`unexpected mount spec: ${mountSpec}`)
  return mountSpec.slice(0, -suffix.length)
}

/* ------------------------------------------------------------------------- */
/* Review Focus #1: Container security flags, runtime guard, timeout & redaction */
/* ------------------------------------------------------------------------- */

describe('buildCadContainerArgs (Review Focus #1)', () => {
  it('enforces --network=none, --cap-drop=ALL, --security-opt=no-new-privileges, --read-only, tmpfs, resource caps, and UID 1000', () => {
    const args = buildCadContainerArgs({
      image: DEFAULT_CAD_RUNNER_IMAGE,
      workDir: '/tmp/overseeker-cad-abc123',
      command: 'build',
    })

    expect(args).toEqual([
      'run',
      '--rm',
      '--network=none',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--read-only',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,size=256m',
      '--pids-limit',
      '64',
      '--memory',
      '2g',
      '--cpus',
      '2',
      '--user',
      '1000:1000',
      '-v',
      '/tmp/overseeker-cad-abc123:/work:rw',
      DEFAULT_CAD_RUNNER_IMAGE,
      'build',
    ])
  })

  it('appends sanitized inputFilename for convert command and supports custom limits', () => {
    const args = buildCadContainerArgs({
      image: 'custom/cad-runner:v1',
      workDir: '/tmp/work-1',
      command: 'convert',
      inputFilename: 'C:\\Users\\Alice\\CAD Exports\\Bracket Rev 2.STP',
      memoryLimit: '4g',
      pidsLimit: 32,
      cpus: '1.5',
    })

    expect(args).toContain('--memory')
    expect(args[args.indexOf('--memory') + 1]).toBe('4g')
    expect(args[args.indexOf('--pids-limit') + 1]).toBe('32')
    expect(args[args.indexOf('--cpus') + 1]).toBe('1.5')
    expect(args.slice(-3)).toEqual(['custom/cad-runner:v1', 'convert', 'Bracket Rev 2.stp'])
  })

  it('rejects option-like image names and missing convert inputFilename', () => {
    expect(() =>
      buildCadContainerArgs({
        image: '--privileged',
        workDir: '/tmp/work',
        command: 'build',
      }),
    ).toThrow(CadRunnerError)

    expect(() =>
      buildCadContainerArgs({
        image: DEFAULT_CAD_RUNNER_IMAGE,
        workDir: '/tmp/work',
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
/* Review Focus #2: Magic-byte validation, zip-bomb & >25 MiB caps           */
/* ------------------------------------------------------------------------- */

describe('validateCadBinaryMagic (Review Focus #2)', () => {
  it('accepts valid GLB, STEP (including non-UTF8 header), ASCII/binary STL, and 3MF payloads', () => {
    expect(() => validateCadBinaryMagic('glb', makeValidGlb())).not.toThrow()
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

  it('rejects spoofed or truncated GLB, STEP, STL, and 3MF magic bytes', () => {
    // Truncated GLB (< 12 bytes) and spoofed GLB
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

    // Spoofed 3MF
    expect(() => validateCadBinaryMagic('3mf', Buffer.from('not a zip'))).toThrow(CadRunnerError)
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
/* CadRunner end-to-end execution with fake CommandRunner                    */
/* ------------------------------------------------------------------------- */

describe('createCadRunner', () => {
  it('runBuild123d writes script/params, executes hardened container, validates outputs, and cleans up temp workdir', async () => {
    const calls: Array<{ command: string; args: readonly string[] }> = []
    let capturedWorkDir = ''
    let capturedScript = ''
    let capturedParams = ''

    const fakeRunner: CadCommandRunner = async (command, args) => {
      calls.push({ command, args })
      capturedWorkDir = extractMountedWorkDir(args)
      capturedScript = await readFile(join(capturedWorkDir, 'script.py'), 'utf8')
      capturedParams = await readFile(join(capturedWorkDir, 'params.json'), 'utf8')

      const outDir = join(capturedWorkDir, 'out')
      await writeFile(join(outDir, 'model.glb'), makeValidGlb(16))
      await writeFile(join(outDir, 'model.step'), makeValidStep())
      await writeFile(join(outDir, 'model.stl'), makeValidBinaryStl(2))
      await writeFile(join(outDir, 'model.3mf'), makeMinimalZip())
      await writeFile(
        join(outDir, 'meta.json'),
        JSON.stringify({
          boundsMm: { x: 40, y: 20, z: 10 },
          parts: [{ id: 'base', name: 'base', boundsMm: { x: 40, y: 20, z: 10 } }],
          triangleCount: 12,
        }),
      )
      return { code: 0, stdout: '', stderr: '' }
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
    expect(calls[0]!.args).toContain('build')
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

    // Temp workspace MUST be cleaned up after completion.
    await expect(access(capturedWorkDir)).rejects.toThrow()
  })

  it('runBuild123d returns structured error on non-zero exit and strips host temp paths (Review Focus #1)', async () => {
    let capturedWorkDir = ''
    const fakeRunner: CadCommandRunner = async (_cmd, args) => {
      capturedWorkDir = extractMountedWorkDir(args)
      return {
        code: 1,
        stdout: '',
        stderr: `Error mounting ${capturedWorkDir}/script.py from /Users/alice/secret-repo/file.py: SyntaxError`,
      }
    }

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
    expect(cadErr.message).not.toContain(capturedWorkDir)
    expect(cadErr.message).not.toContain('/Users/alice')
    expect(cadErr.stderr).not.toContain(capturedWorkDir)
    expect(cadErr.stderr).not.toContain('/Users/alice')
    expect(cadErr.message).toContain('/work/script.py')
    await expect(access(capturedWorkDir)).rejects.toThrow()
  })

  it('runBuild123d enforces hard timeout and cleans up temp workspace (Review Focus #1)', async () => {
    let capturedWorkDir = ''
    const hangingRunner: CadCommandRunner = async (_cmd, args) => {
      capturedWorkDir = extractMountedWorkDir(args)
      // Simulate infinite loop in CAD script that never finishes.
      return new Promise(() => {})
    }

    const runner = createCadRunner({ commandRunner: hangingRunner, timeoutMs: 40 })
    let caught: unknown
    try {
      await runner.runBuild123d({ script: 'while True: pass' })
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(CadRunnerError)
    const cadErr = caught as CadRunnerError
    expect(cadErr.code).toBe('TIMEOUT')
    expect(cadErr.statusCode).toBe(504)
    expect(cadErr.exitCode).toBe(124)
    expect(cadErr.message).not.toContain(capturedWorkDir)
    await expect(access(capturedWorkDir)).rejects.toThrow()
  })

  it('runBuild123d rejects symlink output escape attempts from inside container', async () => {
    const symlinkRunner: CadCommandRunner = async (_cmd, args) => {
      const workDir = extractMountedWorkDir(args)
      const outDir = join(workDir, 'out')
      // Simulate malicious container script placing a symlink in /work/out
      await symlink(DOCKERFILE_PATH, join(outDir, 'model.glb'))
      return { code: 0, stdout: '', stderr: '' }
    }

    const runner = createCadRunner({ commandRunner: symlinkRunner })
    await expect(
      runner.runBuild123d({ script: 'result = None' }),
    ).rejects.toMatchObject({
      code: 'INVALID_OUTPUT',
      message: expect.stringMatching(/symlink/i),
    })
  })

  it('runBuild123d rejects oversized scripts, bad parameter names, and non-finite parameters before invoking container', async () => {
    let invoked = false
    const fakeRunner: CadCommandRunner = async () => {
      invoked = true
      return { code: 0, stdout: '', stderr: '' }
    }
    const runner = createCadRunner({ commandRunner: fakeRunner })

    await expect(
      runner.runBuild123d({ script: 'x'.repeat(MAX_CAD_SCRIPT_CHARS + 1) }),
    ).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' })

    await expect(
      runner.runBuild123d({
        script: 'result = 1',
        parameters: JSON.parse('{"__proto__": 1}') as Record<string, number>,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    await expect(
      runner.runBuild123d({ script: 'result = 1', parameters: { _private: 1 } }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    await expect(
      runner.runBuild123d({ script: 'result = 1', parameters: { width: Number.NaN } }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    expect(invoked).toBe(false)
  })

  it('runBuild123d rejects spoofed or oversized container outputs', async () => {
    const spoofedGlbRunner: CadCommandRunner = async (_cmd, args) => {
      const workDir = extractMountedWorkDir(args)
      await writeFile(join(workDir, 'out', 'model.glb'), Buffer.from('not-a-glb-file-at-all'))
      return { code: 0, stdout: '', stderr: '' }
    }
    await expect(
      createCadRunner({ commandRunner: spoofedGlbRunner }).runBuild123d({ script: 'result = 1' }),
    ).rejects.toMatchObject({ code: 'INVALID_FORMAT' })

    const spoofedStepRunner: CadCommandRunner = async (_cmd, args) => {
      const workDir = extractMountedWorkDir(args)
      await writeFile(join(workDir, 'out', 'model.glb'), makeValidGlb())
      await writeFile(join(workDir, 'out', 'model.step'), Buffer.from('spoofed step content'))
      return { code: 0, stdout: '', stderr: '' }
    }
    await expect(
      createCadRunner({ commandRunner: spoofedStepRunner }).runBuild123d({ script: 'result = 1' }),
    ).rejects.toMatchObject({ code: 'INVALID_FORMAT' })
  })

  it('convertModel handles Windows paths, spaces, and all 5 supported formats without shell interpolation (Review Focus #5)', async () => {
    const cases: Array<{ filename: string; expectedArg: string; data: Buffer }> = [
      {
        filename: 'C:\\Users\\demo\\SolidWorks Exports\\Main Bracket Rev 2.STEP',
        expectedArg: 'Main Bracket Rev 2.step',
        data: makeValidStep('/* Pi\xe9ce */\n'),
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
        data: makeValidGlb(12),
      },
    ]

    for (const tc of cases) {
      let capturedArgs: readonly string[] = []
      let writtenInputSize = 0
      const fakeRunner: CadCommandRunner = async (_cmd, args) => {
        capturedArgs = args
        const workDir = extractMountedWorkDir(args)
        const inputFilename = args[args.length - 1]!
        const inputData = await readFile(join(workDir, inputFilename))
        writtenInputSize = inputData.length

        const outDir = join(workDir, 'out')
        await writeFile(join(outDir, 'model.glb'), makeValidGlb(24))
        await writeFile(
          join(outDir, 'meta.json'),
          JSON.stringify({
            boundsMm: { x: 100, y: 50, z: 25 },
            parts: [{ id: 'part_1', name: 'part_1', boundsMm: { x: 100, y: 50, z: 25 } }],
            triangleCount: 48,
          }),
        )
        return { code: 0, stdout: '', stderr: '' }
      }

      const runner = createCadRunner({ commandRunner: fakeRunner })
      const output = await runner.convertModel({ filename: tc.filename, data: tc.data })

      expect(capturedArgs.slice(-2)).toEqual(['convert', tc.expectedArg])
      expect(writtenInputSize).toBe(tc.data.length)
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
        return { code: 0, stdout: '', stderr: '' }
      },
    })

    await expect(
      runner.convertModel({ filename: 'fake.step', data: Buffer.from('not step data') }),
    ).rejects.toMatchObject({ code: 'INVALID_FORMAT' })

    expect(called).toBe(false)
  })

  it('maps exit code 127 to RUNTIME_UNAVAILABLE (503) and honors OVERSEEKER_CAD_RUNNER_IMAGE env override', async () => {
    expect(CAD_RUNNER_IMAGE_ENV).toBe('OVERSEEKER_CAD_RUNNER_IMAGE')
    expect(DEFAULT_CAD_TIMEOUT_MS).toBe(60_000)

    const previousEnv = process.env[CAD_RUNNER_IMAGE_ENV]
    process.env[CAD_RUNNER_IMAGE_ENV] = 'registry.internal/overseeker-cad:2.0'
    try {
      let seenArgs: readonly string[] = []
      const runner = createCadRunner({
        commandRunner: async (_cmd, args) => {
          seenArgs = args
          return { code: 127, stdout: '', stderr: 'docker: not found' }
        },
      })
      await expect(
        runner.runBuild123d({ script: 'result = None' }),
      ).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE', statusCode: 503 })
      expect(seenArgs).toContain('registry.internal/overseeker-cad:2.0')
    } finally {
      if (previousEnv === undefined) delete process.env[CAD_RUNNER_IMAGE_ENV]
      else process.env[CAD_RUNNER_IMAGE_ENV] = previousEnv
    }
  })

  it('redactHostPaths removes macOS, Linux, and Windows user/temp paths without mangling /work', () => {
    const sample =
      'failed at /var/folders/ab/cd/T/overseeker-cad-xyz/script.py and /Users/demo/code/app.ts and C:\\Users\\demo\\file.step vs /work/script.py'
    const cleaned = redactHostPaths(sample, '/var/folders/ab/cd/T/overseeker-cad-xyz')
    expect(cleaned).not.toContain('/var/folders/')
    expect(cleaned).not.toContain('/Users/demo')
    expect(cleaned).not.toContain('C:\\Users\\demo')
    expect(cleaned).toContain('/work/script.py')
  })
})

/* ------------------------------------------------------------------------- */
/* Container artifacts sanity: runner.py py_compile & Dockerfile contract    */
/* ------------------------------------------------------------------------- */

describe('deploy/cad-runner artifacts', () => {
  it('passes python3 -m py_compile on deploy/cad-runner/runner.py', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'overseeker-pycache-'))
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

  it('runner.py resolve_work_path strictly bounds paths inside /work and clean-room 3MF writer produces valid ZIP', async () => {
    const pyCheck = `
import importlib.util, pathlib, tempfile, zipfile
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

    # Parameter validation
    assert mod.validate_params({"width": 40, "height": 12.5}) == {"width": 40.0, "height": 12.5}
    for bad_params in [{"width": True}, {"width": float("nan")}, {"_bad": 1}, "not-a-dict"]:
        try:
            mod.validate_params(bad_params)
            raise AssertionError(f"Expected param rejection for {bad_params!r}")
        except mod.CadCliError:
            pass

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
