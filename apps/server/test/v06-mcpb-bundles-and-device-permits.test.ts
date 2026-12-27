/**
 * Comprehensive backend tests for v0.6.0:
 *  1. Schema v59 migration, idempotency, backup/restore round-trip, & FK/offboarding cleanup
 *  2. Admin per-device MCP permits (`device_scope`, `mcp_server_device_permits`),
 *     member privacy isolation, permit picker endpoint, strict 403 enforcement, and
 *     revocation stripping
 *  3. Self-contained `.mcpb` ZIP archive validation (25 MiB cap, zip-slip, symlinks,
 *     encryption, 5,000-entry cap, 100 MiB uncompressed cap), `${__dirname}` POSIX/Windows
 *     placeholder resolution, bundle upload/delete routes, and safe Open Terminal unpacking
 *  4. Curated 1-click starter connector catalog (`STARTER_MCP_CATALOG`) coverage
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { deflateRawSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import {
  STARTER_MCP_CATALOG,
  type McpImportPreviewResult,
  type McpServer,
  type OrgPermitDevice,
} from '@morehelm/shared'
import { buildApp } from '../src/app.js'
import { createDb, migrate, newId, nowIso, SCHEMA_VERSION, type Db } from '../src/db.js'
import { createSession, hashPassword } from '../src/auth.js'
import { exportBackup, restoreBackup, validateBackup } from '../src/backup.js'
import { serializeOpenTerminalConfig } from '../src/device/open-terminal.js'
import {
  MAX_MCPB_ARCHIVE_BYTES,
  MAX_MCPB_ENTRY_COUNT,
  MAX_MCPB_UNCOMPRESSED_BYTES,
  MCPB_MARKER_FILENAME,
  extractMcpbEntriesFromZip,
  extractMcpbManifestFromZip,
  resolveMcpbDirnamePlaceholders,
  validateMcpbArchiveForInstall,
} from '../src/mcpb-archive.js'
import {
  buildChatOrgMcpServers,
  hubLocalMcpUnavailableReason,
  mcpServerTargetHash,
  parseMcpUserConfigFields,
  resolveEffectiveMcpDefinitionsDetailed,
} from '../src/mcp.js'
import { reconcileDeviceMcpServers, retryStaleDeviceMcpServers } from '../src/routes/mcp.js'
import { resetRateLimits } from '../src/rate-limit.js'

const TEST_SECRET_KEY = '59'.repeat(32)
const ORIGIN = 'http://localhost'
const TEST_PASSWORD = 'correct-horse-battery-staple'

interface ZipEntrySpec {
  name: string
  content: Buffer | string
  deflate?: boolean
  flags?: number
  extAttr?: number
  /** Override declared uncompressed size in CD/LFH (to test spoofed zip-bomb headers). */
  declaredUncompSize?: number
}

function buildZip(entries: readonly ZipEntrySpec[]): Buffer {
  const localParts: Buffer[] = []
  const cdParts: Buffer[] = []
  let offset = 0

  for (const spec of entries) {
    const nameBuf = Buffer.from(spec.name, 'utf8')
    const rawBuf = Buffer.isBuffer(spec.content) ? spec.content : Buffer.from(spec.content, 'utf8')
    const compBuf = spec.deflate ? deflateRawSync(rawBuf) : rawBuf
    const method = spec.deflate ? 8 : 0
    const flags = spec.flags ?? 0
    const extAttr = spec.extAttr ?? 0
    const uncompSize = spec.declaredUncompSize ?? rawBuf.length

    const lfh = Buffer.alloc(30)
    lfh.writeUInt32LE(0x04034b50, 0)
    lfh.writeUInt16LE(20, 4)
    lfh.writeUInt16LE(flags, 6)
    lfh.writeUInt16LE(method, 8)
    lfh.writeUInt32LE(compBuf.length, 18)
    lfh.writeUInt32LE(uncompSize, 22)
    lfh.writeUInt16LE(nameBuf.length, 26)

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(0x0314, 4) // Unix made-by
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(flags, 8)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt32LE(compBuf.length, 20)
    cd.writeUInt32LE(uncompSize, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt32LE(extAttr >>> 0, 38)
    cd.writeUInt32LE(offset, 42)

    localParts.push(lfh, nameBuf, compBuf)
    cdParts.push(cd, nameBuf)
    offset += lfh.length + nameBuf.length + compBuf.length
  }

  const cdBuf = Buffer.concat(cdParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)

  return Buffer.concat([...localParts, cdBuf, eocd])
}

interface FakeOpenTerminalDevice {
  baseUrl: string
  homeDir: string
  files: Map<string, Buffer>
  writeCalls: string[]
  uploadCalls: string[]
  deleteCalls: string[]
  close(): Promise<void>
}

async function startFakeOpenTerminal(
  expectedToken: string,
  homeDir = '/home/tester',
): Promise<FakeOpenTerminalDevice> {
  const files = new Map<string, Buffer>()
  const writeCalls: string[] = []
  const uploadCalls: string[] = []
  const deleteCalls: string[] = []

  const normalize = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '')
  const normHome = normalize(homeDir)

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.writeHead(401)
      res.end()
      return
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')

    if (req.method === 'GET' && url.pathname === '/files/list') {
      const rawDir = url.searchParams.get('directory') ?? '.'
      const targetDir = rawDir === '.' ? normHome : normalize(rawDir)
      const prefix = `${targetDir}/`
      const childMap = new Map<string, { name: string; type: 'file' | 'directory'; size?: number }>()
      for (const [filePath, buf] of files.entries()) {
        if (!filePath.startsWith(prefix)) continue
        const rest = filePath.slice(prefix.length)
        const slashIdx = rest.indexOf('/')
        if (slashIdx < 0) {
          childMap.set(rest, { name: rest, type: 'file', size: buf.byteLength })
        } else {
          const dirName = rest.slice(0, slashIdx)
          if (!childMap.has(dirName)) {
            childMap.set(dirName, { name: dirName, type: 'directory' })
          }
        }
      }
      const entries = [...childMap.values()].sort((a, b) => a.name.localeCompare(b.name))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ dir: targetDir, entries }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/files/read') {
      const p = normalize(url.searchParams.get('path') ?? '')
      const content = files.get(p)
      if (content === undefined) {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(content.toString('utf8'))
      return
    }

    if (req.method === 'POST' && url.pathname === '/files/write') {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          path: string
          content: string
        }
        const p = normalize(body.path)
        files.set(p, Buffer.from(body.content, 'utf8'))
        writeCalls.push(p)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, path: p }))
      })
      return
    }

    if (req.method === 'POST' && url.pathname === '/files/upload') {
      const directory = normalize(url.searchParams.get('directory') ?? normHome)
      const contentType = req.headers['content-type'] ?? ''
      const match = /boundary=([^;\s]+)/i.exec(contentType)
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks)
        const boundary = match?.[1] ?? ''
        const headerSep = Buffer.from('\r\n\r\n', 'utf8')
        const sepIdx = raw.indexOf(headerSep)
        const headerText = sepIdx >= 0 ? raw.subarray(0, sepIdx).toString('utf8') : ''
        const fnMatch = /filename="([^"]+)"/i.exec(headerText)
        const fileName = fnMatch?.[1] ?? 'upload.bin'
        const endMarker = Buffer.from(`\r\n--${boundary}--`, 'utf8')
        const endIdx = raw.indexOf(endMarker, sepIdx + 4)
        const payload =
          sepIdx >= 0 && endIdx >= 0 ? raw.subarray(sepIdx + 4, endIdx) : Buffer.alloc(0)
        const targetPath = `${directory}/${fileName}`
        files.set(targetPath, Buffer.from(payload))
        uploadCalls.push(targetPath)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, path: targetPath }))
      })
      return
    }

    if (req.method === 'DELETE' && url.pathname === '/files/delete') {
      const p = normalize(url.searchParams.get('path') ?? '')
      deleteCalls.push(p)
      const deleted = files.delete(p)
      if (!deleted) {
        // Also allow deleting an empty virtual directory cleanly.
        const hasChild = [...files.keys()].some((k) => k.startsWith(`${p}/`))
        if (hasChild) {
          res.writeHead(400)
          res.end(JSON.stringify({ detail: 'directory not empty' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    res.writeHead(404)
    res.end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    homeDir: normHome,
    files,
    writeCalls,
    uploadCalls,
    deleteCalls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

async function seedOrg(db: Db, label: string): Promise<string> {
  const orgId = `org_${newId()}`
  await db.run(`INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4)`, [
    orgId,
    label,
    `${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${orgId.slice(-6)}`,
    nowIso(),
  ])
  return orgId
}

async function seedUser(db: Db, orgId: string, role: 'owner' | 'admin' | 'member', label: string) {
  const userId = `u_${newId()}`
  const email = `${label}-${userId.slice(-4)}@example.test`
  await db.run(
    `INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)`,
    [userId, email, label, hashPassword(TEST_PASSWORD), nowIso()],
  )
  await db.run(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)`, [
    orgId,
    userId,
    role,
  ])
  const token = await createSession(db, userId, 'password')
  const csrf = randomBytes(32).toString('base64url')
  return {
    userId,
    email,
    name: label,
    cookie: `wb_session=${token}; morehelm_csrf=${csrf}`,
    csrf,
  }
}

async function seedOpenTerminalDevice(
  db: Db,
  orgId: string,
  ownerUserId: string,
  name: string,
  baseUrl: string,
  token: string,
  disconnectedAt: string | null = null,
): Promise<string> {
  const deviceId = `dev_${newId()}`
  const configJson = serializeOpenTerminalConfig({ baseUrl, token })
  await db.run(
    `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json, disconnected_at, created_at)
     VALUES ($1, $2, $3, $4, 'open-terminal', 'online', '{"terminal":true,"files":true,"browser":false,"desktop":false,"harnesses":["opencode"]}', $5, $6, $7)`,
    [deviceId, orgId, ownerUserId, name, configJson, disconnectedAt, nowIso()],
  )
  return deviceId
}

async function seedLocalDevice(
  db: Db,
  orgId: string,
  ownerUserId: string,
  name: string,
): Promise<string> {
  const deviceId = `dev_${newId()}`
  await db.run(
    `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json, created_at)
     VALUES ($1, $2, $3, $4, 'local', 'online', '{"terminal":false,"files":false,"browser":false,"desktop":false,"harnesses":["mock"]}', '{}', $5)`,
    [deviceId, orgId, ownerUserId, name, nowIso()],
  )
  return deviceId
}

function injectJson(
  app: FastifyInstance,
  auth: { cookie: string; csrf: string },
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  payload?: Record<string, unknown>,
) {
  return app.inject({
    method,
    url,
    headers: {
      cookie: auth.cookie,
      origin: ORIGIN,
      accept: 'application/json',
      ...(method === 'GET' ? {} : { 'x-csrf-token': auth.csrf }),
    },
    ...(payload !== undefined ? { payload } : {}),
  })
}

function makeDemoMcpbZip(opts?: {
  name?: string
  version?: string
  rootPrefix?: string
  includeBinary?: boolean
  extraFileContent?: string
}): Buffer {
  const name = opts?.name ?? 'acme-bundle'
  const version = opts?.version ?? '1.0.0'
  const prefix = opts?.rootPrefix ?? 'acme-bundle/'
  const manifest = JSON.stringify({
    manifest_version: '0.1',
    name,
    version,
    display_name: 'Acme Bundle',
    description: 'Self-contained demo extension',
    server: {
      type: 'node',
      entry_point: 'dist/index.js',
      mcp_config: {
        command: 'node',
        args: ['${__dirname}/dist/index.js'],
        env: {
          BUNDLE_DATA_DIR: '${__dirname}/data',
        },
      },
    },
  })
  const entries: ZipEntrySpec[] = [
    { name: `${prefix}manifest.json`, content: manifest, deflate: true },
    {
      name: `${prefix}dist/index.js`,
      content: opts?.extraFileContent ?? `console.log("acme-bundle v${version}");\n`,
      deflate: true,
    },
    { name: `${prefix}data/readme.txt`, content: 'bundled asset\n', deflate: false },
  ]
  if (opts?.includeBinary) {
    // Include raw NUL + non-UTF-8 bytes so binary upload path is exercised.
    entries.push({
      name: `${prefix}bin/native.wasm`,
      content: Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0xff, 0xfe]),
      deflate: true,
    })
  }
  return buildZip(entries)
}

describe('mcpb-archive unit validation & ${__dirname} resolution', () => {
  it('raises MAX_MCPB_ARCHIVE_BYTES to 25 MiB and validates safe archives', () => {
    expect(MAX_MCPB_ARCHIVE_BYTES).toBe(25 * 1024 * 1024)
    expect(MAX_MCPB_ENTRY_COUNT).toBe(5_000)
    expect(MAX_MCPB_UNCOMPRESSED_BYTES).toBe(100 * 1024 * 1024)

    const zip = makeDemoMcpbZip({ includeBinary: true })
    const res = validateMcpbArchiveForInstall(zip)
    expect(res.entryCount).toBe(4)
    expect(res.rootPrefix).toBe('acme-bundle/')
    expect(res.sha256).toBe(createHash('sha256').update(zip).digest('hex'))
    expect(res.totalUncompressedBytes).toBeGreaterThan(20)

    const extracted = extractMcpbEntriesFromZip(zip)
    expect(extracted.entries.map((e) => e.relativePath)).toEqual([
      'manifest.json',
      'dist/index.js',
      'data/readme.txt',
      'bin/native.wasm',
    ])
  })

  it('rejects zip-slip paths, backslashes, drive letters, NUL bytes, symlinks, encrypted entries, >5000 entries, and >100 MiB uncompressed', () => {
    const manifest = JSON.stringify({
      name: 'bad',
      version: '1.0.0',
      server: { type: 'node', entry_point: 'index.js' },
    })

    for (const badPath of [
      '../escape.js',
      'sub/../../escape.js',
      '/etc/passwd',
      'sub\\win.js',
      'C:evil.js',
      'foo\0bar.js',
    ]) {
      const zip = buildZip([
        { name: 'manifest.json', content: manifest },
        { name: badPath, content: 'x' },
      ])
      expect(() => validateMcpbArchiveForInstall(zip)).toThrow()
    }

    // Unix symlink entry (S_IFLNK = 0o120000 in upper 16 bits of external attributes)
    const symlinkZip = buildZip([
      { name: 'manifest.json', content: manifest },
      { name: 'link.js', content: '/etc/passwd', extAttr: (0o120777 << 16) >>> 0 },
    ])
    expect(() => validateMcpbArchiveForInstall(symlinkZip)).toThrow(/symlink/i)

    // Encrypted entry
    const encZip = buildZip([{ name: 'manifest.json', content: manifest, flags: 0x1 }])
    expect(() => validateMcpbArchiveForInstall(encZip)).toThrow(/encrypted/i)

    // Exceeds 5,000 entries
    const manyEntries: ZipEntrySpec[] = [{ name: 'manifest.json', content: manifest }]
    for (let i = 0; i < 5_000; i++) {
      manyEntries.push({ name: `f/file-${i}.txt`, content: '' })
    }
    const tooManyZip = buildZip(manyEntries)
    expect(() => validateMcpbArchiveForInstall(tooManyZip)).toThrow(/5000/)

    // Exceeds 100 MiB declared uncompressed size
    const hugeDeclared = buildZip([
      { name: 'manifest.json', content: manifest },
      {
        name: 'big.bin',
        content: 'small',
        deflate: true,
        declaredUncompSize: MAX_MCPB_UNCOMPRESSED_BYTES + 1,
      },
    ])
    expect(() => validateMcpbArchiveForInstall(hugeDeclared)).toThrow(/uncompressed/i)
  })

  it('resolves ${__dirname} placeholders cleanly for POSIX and Windows paths without mutating input', () => {
    const input = {
      type: 'local' as const,
      command: ['node', '${__dirname}/dist/index.js', '--config=${__dirname}/cfg/app.json'],
      environment: {
        ROOT_DIR: '${__dirname}',
        DATA_DIR: '${__dirname}/data/store',
        UNCHANGED: 'https://example.com/path',
      },
    }

    const posix = resolveMcpbDirnamePlaceholders(
      input,
      '/home/alice/.morehelm/extensions/demo/0123456789abcdef',
    )
    expect(posix.command).toEqual([
      'node',
      '/home/alice/.morehelm/extensions/demo/0123456789abcdef/dist/index.js',
      '--config=/home/alice/.morehelm/extensions/demo/0123456789abcdef/cfg/app.json',
    ])
    expect(posix.environment).toEqual({
      ROOT_DIR: '/home/alice/.morehelm/extensions/demo/0123456789abcdef',
      DATA_DIR: '/home/alice/.morehelm/extensions/demo/0123456789abcdef/data/store',
      UNCHANGED: 'https://example.com/path',
    })
    // Input not mutated
    expect(input.command[1]).toBe('${__dirname}/dist/index.js')

    const win = resolveMcpbDirnamePlaceholders(
      input,
      'C:\\Users\\Alice Smith\\.morehelm\\extensions\\demo\\0123456789abcdef',
    )
    expect(win.command).toEqual([
      'node',
      'C:\\Users\\Alice Smith\\.morehelm\\extensions\\demo\\0123456789abcdef\\dist\\index.js',
      '--config=C:\\Users\\Alice Smith\\.morehelm\\extensions\\demo\\0123456789abcdef\\cfg\\app.json',
    ])
    expect(win.environment).toEqual({
      ROOT_DIR: 'C:\\Users\\Alice Smith\\.morehelm\\extensions\\demo\\0123456789abcdef',
      DATA_DIR:
        'C:\\Users\\Alice Smith\\.morehelm\\extensions\\demo\\0123456789abcdef\\data\\store',
      UNCHANGED: 'https://example.com/path',
    })

    const remote = { type: 'remote' as const, url: 'https://mcp.example.com' }
    expect(resolveMcpbDirnamePlaceholders(remote, '/home/alice/.morehelm/extensions/r/abcd')).toEqual(
      remote,
    )

    // P2 regression: multiple ${__dirname} tokens in one value + unrelated URL slashes
    const multi = {
      type: 'local' as const,
      command: ['node', '${__dirname}/a', '${__dirname}/b'],
      environment: {
        PAIR: '${__dirname}/x,${__dirname}/y',
        SPACED: '${__dirname}/a ${__dirname}/b',
        QUOTED: '"${__dirname}/q" https://example.com/keep/slashes',
        ADJ: '${__dirname}/one${__dirname}/two',
      },
    }
    const multiPosix = resolveMcpbDirnamePlaceholders(multi, '/opt/ext/demo/1234')
    expect(multiPosix.environment).toEqual({
      PAIR: '/opt/ext/demo/1234/x,/opt/ext/demo/1234/y',
      SPACED: '/opt/ext/demo/1234/a /opt/ext/demo/1234/b',
      QUOTED: '"/opt/ext/demo/1234/q" https://example.com/keep/slashes',
      ADJ: '/opt/ext/demo/1234/one/opt/ext/demo/1234/two',
    })
    const multiWin = resolveMcpbDirnamePlaceholders(multi, 'C:\\Users\\Alice\\ext\\demo\\1234')
    expect(multiWin.environment).toEqual({
      PAIR: 'C:\\Users\\Alice\\ext\\demo\\1234\\x,C:\\Users\\Alice\\ext\\demo\\1234\\y',
      SPACED: 'C:\\Users\\Alice\\ext\\demo\\1234\\a C:\\Users\\Alice\\ext\\demo\\1234\\b',
      QUOTED: '"C:\\Users\\Alice\\ext\\demo\\1234\\q" https://example.com/keep/slashes',
      ADJ: 'C:\\Users\\Alice\\ext\\demo\\1234\\oneC:\\Users\\Alice\\ext\\demo\\1234\\two',
    })
  })

  it('rejects __MACOSX/manifest.json in extractMcpbManifestFromZip and handles trailing 0-byte deflated entries at the exact 100 MiB cap', () => {
    const realManifest = JSON.stringify({
      name: 'real-pkg',
      version: '1.0.0',
      server: { type: 'node', entry_point: 'dist/index.js' },
    })
    const junkManifest = JSON.stringify({
      name: 'junk-macosx',
      version: '0.0.1',
      server: { type: 'node', entry_point: 'bad.js' },
    })

    // Only __MACOSX/manifest.json -> rejected
    const macosxOnly = buildZip([{ name: '__MACOSX/manifest.json', content: junkManifest }])
    expect(() => extractMcpbManifestFromZip(macosxOnly)).toThrow(/manifest\.json/)

    // __MACOSX/manifest.json placed before pkg/manifest.json -> ignores __MACOSX and extracts pkg/manifest.json
    const macosxPlusReal = buildZip([
      { name: '__MACOSX/manifest.json', content: junkManifest },
      { name: 'pkg/manifest.json', content: realManifest },
    ])
    expect(JSON.parse(extractMcpbManifestFromZip(macosxPlusReal)).name).toBe('real-pkg')

    // Exact 100 MiB boundary + trailing 0-byte deflated entry must succeed without ERR_OUT_OF_RANGE
    const manifestBuf = Buffer.from(realManifest, 'utf8')
    const fillerSize = MAX_MCPB_UNCOMPRESSED_BYTES - manifestBuf.byteLength
    const filler = Buffer.alloc(fillerSize, 0x61) // compresses to ~100 KB
    const exactBoundaryZip = buildZip([
      { name: 'manifest.json', content: manifestBuf, deflate: true },
      { name: 'big.txt', content: filler, deflate: true },
      { name: 'empty.txt', content: Buffer.alloc(0), deflate: true },
    ])
    const extracted = extractMcpbEntriesFromZip(exactBoundaryZip)
    expect(extracted.validation.totalUncompressedBytes).toBe(MAX_MCPB_UNCOMPRESSED_BYTES)
    expect(extracted.entries.find((e) => e.relativePath === 'empty.txt')?.content.byteLength).toBe(0)

    // Trailing 1-byte deflated entry with spoofed declaredUncompSize=0 at exact 100 MiB boundary must fail closed
    const spoofedOverflowZip = buildZip([
      { name: 'manifest.json', content: manifestBuf, deflate: true },
      { name: 'big.txt', content: filler, deflate: true },
      { name: 'sneaky.txt', content: Buffer.from('x'), deflate: true, declaredUncompSize: 0 },
    ])
    expect(() => extractMcpbEntriesFromZip(spoofedOverflowZip)).toThrow(/size/i)
  })
})

describe('Curated STARTER_MCP_CATALOG coverage', () => {
  it('covers Microsoft 365, Google Workspace, GitHub, Filesystem, Playwright, and CAD / SolidWorks with no duplicate IDs or slugs', () => {
    const ids = STARTER_MCP_CATALOG.map((item) => item.id)
    expect(new Set(ids).size).toBe(ids.length)

    const slugs = STARTER_MCP_CATALOG.map((item) => item.mcp?.slug).filter(Boolean)
    expect(new Set(slugs).size).toBe(slugs.length)

    expect(STARTER_MCP_CATALOG.some((c) => c.id === 'microsoft-365-entra')).toBe(true)
    expect(STARTER_MCP_CATALOG.some((c) => c.id === 'google-workspace-oauth')).toBe(true)
    expect(STARTER_MCP_CATALOG.some((c) => c.id === 'github')).toBe(true)
    expect(STARTER_MCP_CATALOG.some((c) => c.id === 'filesystem')).toBe(true)
    expect(STARTER_MCP_CATALOG.some((c) => c.id === 'playwright')).toBe(true)

    const cad = STARTER_MCP_CATALOG.find((c) => c.id === 'solidworks-cad-bridge')
    expect(cad).toBeDefined()
    expect(cad?.category).toBe('CAD & Engineering')
    expect(cad?.execution).toBe('device-local')
    expect(cad?.mcp?.slug).toBe('solidworks-cad-bridge')
    expect(cad?.mcp?.userConfig?.map((f) => f.key)).toEqual([
      'SOLIDWORKS_INSTALL_DIR',
      'CAD_EXPORT_DIR',
    ])
  })

  it('uses GitHub\'s own hosted server, with the member\'s token sent as its Authorization header', () => {
    const github = STARTER_MCP_CATALOG.find((c) => c.id === 'github')?.mcp
    expect(github).toMatchObject({ type: 'remote', url: 'https://api.githubcopilot.com/mcp/' })
    expect(github?.userConfig?.[0]).toMatchObject({ targetKey: 'Authorization', sensitive: true, required: true })
  })

  it('declares only personal fields the server accepts', () => {
    for (const { id, mcp } of STARTER_MCP_CATALOG) {
      if (mcp?.userConfig) expect(parseMcpUserConfigFields(mcp.userConfig, mcp.type), id).toMatchObject({ ok: true })
    }
  })
})

describe('v0.6.0 Admin Per-Device Permits, .mcpb Bundle Storage & Safe Device Unpacking', () => {
  let db: Db
  let app: FastifyInstance
  let orgId: string
  let otherOrgId: string
  let admin: Awaited<ReturnType<typeof seedUser>>
  let alice: Awaited<ReturnType<typeof seedUser>>
  let bob: Awaited<ReturnType<typeof seedUser>>
  let carol: Awaited<ReturnType<typeof seedUser>>
  let otherUser: Awaited<ReturnType<typeof seedUser>>
  let fakeAliceOt: FakeOpenTerminalDevice
  let fakeBobOt: FakeOpenTerminalDevice
  let fakeAdminOt: FakeOpenTerminalDevice
  let aliceDevId: string
  let bobDevId: string
  let adminDevId: string
  let localDevId: string
  let otherOrgDevId: string
  const prevSecret = process.env.INSTANCE_SECRET_KEY

  beforeEach(async () => {
    process.env.INSTANCE_SECRET_KEY = TEST_SECRET_KEY
    resetRateLimits()
    db = await createDb(':memory:')
    orgId = await seedOrg(db, 'Acme Engineering')
    otherOrgId = await seedOrg(db, 'Other Corp')
    admin = await seedUser(db, orgId, 'owner', 'Admin')
    alice = await seedUser(db, orgId, 'member', 'Alice')
    bob = await seedUser(db, orgId, 'member', 'Bob')
    carol = await seedUser(db, orgId, 'member', 'Carol')
    otherUser = await seedUser(db, otherOrgId, 'owner', 'Outsider')

    fakeAliceOt = await startFakeOpenTerminal('tok-alice', '/home/alice')
    fakeBobOt = await startFakeOpenTerminal('tok-bob', '/home/bob')
    fakeAdminOt = await startFakeOpenTerminal('tok-admin', '/home/admin')

    aliceDevId = await seedOpenTerminalDevice(
      db,
      orgId,
      alice.userId,
      'Alice Workstation',
      fakeAliceOt.baseUrl,
      'tok-alice',
    )
    bobDevId = await seedOpenTerminalDevice(
      db,
      orgId,
      bob.userId,
      'Bob Laptop',
      fakeBobOt.baseUrl,
      'tok-bob',
    )
    adminDevId = await seedOpenTerminalDevice(
      db,
      orgId,
      admin.userId,
      'Admin Desktop',
      fakeAdminOt.baseUrl,
      'tok-admin',
    )
    localDevId = await seedLocalDevice(db, orgId, alice.userId, 'Hub Local')
    otherOrgDevId = await seedOpenTerminalDevice(
      db,
      otherOrgId,
      otherUser.userId,
      'Other Org Machine',
      fakeAliceOt.baseUrl,
      'tok-other',
    )

    app = buildApp(db, { enforceLegalAcceptance: false })
    await app.ready()
  })

  afterEach(async () => {
    await app?.close()
    await fakeAliceOt?.close()
    await fakeBobOt?.close()
    await fakeAdminOt?.close()
    await db?.close()
    if (prevSecret === undefined) delete process.env.INSTANCE_SECRET_KEY
    else process.env.INSTANCE_SECRET_KEY = prevSecret
  })

  it('migrates schema v59 idempotently and preserves device permits & binary bundles across backup/restore', async () => {
    expect(SCHEMA_VERSION).toBe('61')
    await migrate(db)

    // Create device-scoped server + upload binary .mcpb bundle
    const created = await injectJson(app, admin, 'PUT', '/api/mcp/servers/cad-ext', {
      type: 'local',
      command: ['node', '${__dirname}/dist/index.js'],
      deviceScope: 'selected',
      allowedDeviceIds: [aliceDevId],
    })
    expect(created.statusCode).toBe(200)

    const bundleBuf = makeDemoMcpbZip({ name: 'cad-ext', includeBinary: true })
    const uploaded = await injectJson(app, admin, 'PUT', '/api/mcp/servers/cad-ext/bundle', {
      archiveBase64: bundleBuf.toString('base64'),
      filename: 'cad-ext.mcpb',
    })
    expect(uploaded.statusCode).toBe(200)

    // Export -> validate -> restore into fresh DB
    const archive = await exportBackup(db)
    expect(archive.manifest.schemaVersion).toBe('61')

    const restoredDb = await createDb(':memory:')
    try {
      const validated = await validateBackup(restoredDb, archive)
      await restoreBackup(restoredDb, validated)

      const srvRow = await restoredDb.get<{ device_scope: string }>(
        'SELECT device_scope FROM mcp_servers WHERE org_id = $1 AND name = $2',
        [orgId, 'cad-ext'],
      )
      expect(srvRow?.device_scope).toBe('selected')

      const permitRows = await restoredDb.all<{ device_id: string }>(
        'SELECT device_id FROM mcp_server_device_permits WHERE org_id = $1 AND server_name = $2',
        [orgId, 'cad-ext'],
      )
      expect(permitRows.map((r) => r.device_id)).toEqual([aliceDevId])

      const bundleRow = await restoredDb.get<{
        sha256: string
        size_bytes: number
        filename: string
        archive_data: Uint8Array
      }>(
        'SELECT sha256, size_bytes, filename, archive_data FROM mcp_server_bundles WHERE org_id = $1 AND server_name = $2',
        [orgId, 'cad-ext'],
      )
      expect(bundleRow?.filename).toBe('cad-ext.mcpb')
      expect(bundleRow?.size_bytes).toBe(bundleBuf.byteLength)
      expect(Buffer.from(bundleRow!.archive_data).equals(bundleBuf)).toBe(true)

      // Pre-v59 backup compatibility: schema '58' archive missing new tables & device_scope restores with default 'all'
      const legacyArchive = structuredClone(archive) as unknown as {
        manifest: { schemaVersion: string }
        tables: Record<string, Array<Record<string, unknown>>>
      }
      legacyArchive.manifest.schemaVersion = '58'
      delete legacyArchive.tables.mcp_server_device_permits
      delete legacyArchive.tables.mcp_server_bundles
      for (const row of legacyArchive.tables.mcp_servers ?? []) {
        delete row.device_scope
      }
      const validatedLegacy = await validateBackup(restoredDb, legacyArchive)
      await restoreBackup(restoredDb, validatedLegacy)
      const legacySrv = await restoredDb.get<{ device_scope: string }>(
        'SELECT device_scope FROM mcp_servers WHERE org_id = $1 AND name = $2',
        [orgId, 'cad-ext'],
      )
      expect(legacySrv?.device_scope).toBe('all')
    } finally {
      await restoredDb.close()
    }
  })

  it('enforces admin-only permit-devices picker, validates cross-org/local device IDs, and isolates member privacy in GET /api/mcp/servers', async () => {
    // GET /api/mcp/permit-devices: 401 anon, 403 member, 200 admin (open-terminal only, org-scoped)
    expect((await app.inject({ method: 'GET', url: '/api/mcp/permit-devices' })).statusCode).toBe(401)
    expect((await injectJson(app, alice, 'GET', '/api/mcp/permit-devices')).statusCode).toBe(403)

    const pickerRes = await injectJson(app, admin, 'GET', '/api/mcp/permit-devices')
    expect(pickerRes.statusCode).toBe(200)
    const pickerDevices = pickerRes.json() as OrgPermitDevice[]
    expect(pickerDevices.map((d) => d.id).sort()).toEqual(
      [aliceDevId, bobDevId, adminDevId].sort(),
    )
    expect(pickerDevices.every((d) => d.kind === 'open-terminal')).toBe(true)
    expect(pickerDevices.some((d) => d.id === localDevId || d.id === otherOrgDevId)).toBe(false)
    const aliceEntry = pickerDevices.find((d) => d.id === aliceDevId)
    expect(aliceEntry).toMatchObject({
      name: 'Alice Workstation',
      ownerUserId: alice.userId,
      ownerName: 'Alice',
      ownerEmail: alice.email,
      disconnectedAt: null,
    })

    // Reject cross-org, unknown, and local device IDs on PUT /api/mcp/servers/:name
    for (const badId of [otherOrgDevId, localDevId, 'dev_nonexistent']) {
      const bad = await injectJson(app, admin, 'PUT', '/api/mcp/servers/solidworks', {
        type: 'local',
        command: ['uvx', 'solidworks-mcp-server'],
        deviceScope: 'selected',
        allowedDeviceIds: [badId],
      })
      expect(bad.statusCode).toBe(400)
    }

    // Create with Alice + Bob devices permitted
    const ok = await injectJson(app, admin, 'PUT', '/api/mcp/servers/solidworks', {
      type: 'local',
      command: ['uvx', 'solidworks-mcp-server'],
      deviceScope: 'selected',
      allowedDeviceIds: [aliceDevId, bobDevId],
    })
    expect(ok.statusCode).toBe(200)
    expect((ok.json() as McpServer).deviceScope).toBe('selected')
    expect((ok.json() as McpServer).allowedDeviceIds.sort()).toEqual([aliceDevId, bobDevId].sort())

    // CRITICAL PRIVACY RULE: Admin sees both; Alice sees ONLY aliceDevId; Bob sees ONLY bobDevId; Carol sees []
    const adminList = (await injectJson(app, admin, 'GET', '/api/mcp/servers')).json() as McpServer[]
    const aliceList = (await injectJson(app, alice, 'GET', '/api/mcp/servers')).json() as McpServer[]
    const bobList = (await injectJson(app, bob, 'GET', '/api/mcp/servers')).json() as McpServer[]
    const carolList = (await injectJson(app, carol, 'GET', '/api/mcp/servers')).json() as McpServer[]

    expect(adminList[0]?.allowedDeviceIds.sort()).toEqual([aliceDevId, bobDevId].sort())
    expect(aliceList[0]?.allowedDeviceIds).toEqual([aliceDevId])
    expect(bobList[0]?.allowedDeviceIds).toEqual([bobDevId])
    expect(carolList[0]?.allowedDeviceIds).toEqual([])
    expect(JSON.stringify(aliceList)).not.toContain(bobDevId)
    expect(JSON.stringify(carolList)).not.toContain(aliceDevId)
  })

  it('strictly enforces 403 device permits across selection, enable, deliver, and reconcile, and strips revoked devices on permit update', async () => {
    const createRes = await injectJson(app, admin, 'PUT', '/api/mcp/servers/scoped-tool', {
      type: 'local',
      command: ['npx', '-y', '@example/scoped-tool'],
      deviceScope: 'selected',
      allowedDeviceIds: [aliceDevId],
    })
    expect(createRes.statusCode).toBe(200)

    // Bob's unpermitted device gets 403 on selection, enable
    const bobSelect = await injectJson(
      app,
      bob,
      'PUT',
      `/api/devices/${bobDevId}/mcp/selection`,
      { name: 'scoped-tool', selected: true },
    )
    expect(bobSelect.statusCode).toBe(403)
    expect(bobSelect.json().error).toBe(
      'This extension is not permitted on this device by a workspace admin.',
    )

    const bobEnable = await injectJson(
      app,
      bob,
      'POST',
      `/api/devices/${bobDevId}/mcp/servers/scoped-tool/enable`,
      {},
    )
    expect(bobEnable.statusCode).toBe(403)
    expect(bobEnable.json().error).toBe(
      'This extension is not permitted on this device by a workspace admin.',
    )

    // Even org owner's unpermitted device gets 403 on explicit deliver
    const adminDeliver = await injectJson(
      app,
      admin,
      'POST',
      `/api/devices/${adminDevId}/mcp/scoped-tool/deliver`,
      {},
    )
    expect(adminDeliver.statusCode).toBe(403)
    expect(adminDeliver.json().error).toBe(
      'This extension is not permitted on this device by a workspace admin.',
    )

    // Alice's permitted device succeeds on 1-click enable & writes opencode.json
    const aliceEnable = await injectJson(
      app,
      alice,
      'POST',
      `/api/devices/${aliceDevId}/mcp/servers/scoped-tool/enable`,
      {},
    )
    expect(aliceEnable.statusCode).toBe(200)
    expect(aliceEnable.json().delivered).toBe(true)
    const aliceCfgBefore = JSON.parse(
      fakeAliceOt.files.get('/home/alice/.config/opencode/opencode.json')!.toString('utf8'),
    ) as { mcp?: { servers?: Record<string, unknown> } }
    expect(aliceCfgBefore.mcp?.servers?.['scoped-tool']).toBeDefined()

    // Member cannot update device permits (403)
    expect(
      (
        await injectJson(app, alice, 'PUT', '/api/mcp/servers/scoped-tool/device-permits', {
          deviceScope: 'all',
        })
      ).statusCode,
    ).toBe(403)

    // Admin revokes Alice's device and grants Bob's device instead
    const revokeRes = await injectJson(
      app,
      admin,
      'PUT',
      '/api/mcp/servers/scoped-tool/device-permits',
      {
        deviceScope: 'selected',
        deviceIds: [bobDevId],
      },
    )
    expect(revokeRes.statusCode).toBe(200)
    expect(revokeRes.json().allowedDeviceIds).toEqual([bobDevId])
    expect(revokeRes.json().deviceStrip?.removed).toEqual([aliceDevId])

    // Alice's selection & on-device opencode.json entry were stripped immediately!
    const aliceCfgAfter = JSON.parse(
      fakeAliceOt.files.get('/home/alice/.config/opencode/opencode.json')!.toString('utf8'),
    ) as { mcp?: { servers?: Record<string, unknown> } }
    expect(aliceCfgAfter.mcp?.servers?.['scoped-tool']).toBeUndefined()

    const aliceStatus = (
      await injectJson(app, alice, 'GET', `/api/devices/${aliceDevId}/mcp`)
    ).json() as { servers: Array<{ name: string; selected: boolean; delivered: boolean; permitted?: boolean }> }
    expect(aliceStatus.servers.find((s) => s.name === 'scoped-tool')).toMatchObject({
      selected: false,
      delivered: false,
      permitted: false,
    })

    // Verify audit event logged
    const audit = await db.get<{ action: string; metadata_json: string }>(
      `SELECT action, metadata_json FROM audit_events
        WHERE org_id = $1 AND action = 'mcp.server.device_permits.update'
        ORDER BY created_at DESC LIMIT 1`,
      [orgId],
    )
    expect(audit?.action).toBe('mcp.server.device_permits.update')

    // Even if a stale selection row exists directly in DB for an unpermitted device, reconcileDeviceMcpServers refuses to deliver it!
    await db.run(
      `INSERT INTO device_mcp_selections (org_id, device_id, selection_json, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (org_id, device_id) DO UPDATE SET selection_json = EXCLUDED.selection_json`,
      [
        orgId,
        aliceDevId,
        JSON.stringify([{ name: 'scoped-tool', targetSha256: 'a'.repeat(64) }]),
        nowIso(),
      ],
    )
    const reconcileOut = await reconcileDeviceMcpServers(db, {
      orgId,
      userId: alice.userId,
      deviceId: aliceDevId,
      config: { baseUrl: fakeAliceOt.baseUrl, token: 'tok-alice' },
    })
    expect(reconcileOut.synced).toEqual([])
    expect(reconcileOut.skipped).toContainEqual({
      name: 'scoped-tool',
      reason: 'This extension is not permitted on this device by a workspace admin.',
    })
  })

  it('previews, stores, unpacks (text + binary), resolves ${__dirname}, caches by sha256, and cleans up .mcpb bundles on device removal/revocation', async () => {
    const bundleZip = makeDemoMcpbZip({
      name: 'acme-bundle',
      version: '1.0.0',
      includeBinary: true,
    })
    const expectedSha = createHash('sha256').update(bundleZip).digest('hex')
    const shortSha = expectedSha.slice(0, 16)

    // 1. Preview returns bundleStats with usesDirname: true
    const previewRes = await injectJson(app, admin, 'POST', '/api/mcp/import/preview', {
      format: 'mcpb-archive',
      archiveBase64: bundleZip.toString('base64'),
    })
    expect(previewRes.statusCode).toBe(200)
    const preview = previewRes.json() as McpImportPreviewResult
    expect(preview.bundleStats).toEqual({
      sha256: expectedSha,
      sizeBytes: bundleZip.byteLength,
      entryCount: 4,
      usesDirname: true,
    })

    // 2. Preview rejects symlink archive
    const symlinkZip = buildZip([
      {
        name: 'manifest.json',
        content: JSON.stringify({
          name: 'bad',
          version: '1.0.0',
          server: { type: 'node', entry_point: 'index.js' },
        }),
      },
      { name: 'evil-link', content: '/etc/shadow', extAttr: (0o120777 << 16) >>> 0 },
    ])
    expect(
      (
        await injectJson(app, admin, 'POST', '/api/mcp/import/preview', {
          format: 'mcpb-archive',
          archiveBase64: symlinkZip.toString('base64'),
        })
      ).statusCode,
    ).toBe(400)

    // 3. Create MCP server with ${__dirname} placeholders & upload bundle
    const saveRes = await injectJson(app, admin, 'PUT', '/api/mcp/servers/acme-bundle', {
      type: 'local',
      command: ['node', '${__dirname}/dist/index.js'],
      environment: { BUNDLE_DATA_DIR: '${__dirname}/data' },
    })
    expect(saveRes.statusCode).toBe(200)
    expect((saveRes.json() as McpServer).hasBundle).toBe(false)

    // Member cannot upload bundle (403)
    expect(
      (
        await injectJson(app, alice, 'PUT', '/api/mcp/servers/acme-bundle/bundle', {
          archiveBase64: bundleZip.toString('base64'),
          filename: 'acme-bundle.mcpb',
        })
      ).statusCode,
    ).toBe(403)

    // Admin uploads bundle
    const uploadRes = await injectJson(app, admin, 'PUT', '/api/mcp/servers/acme-bundle/bundle', {
      archiveBase64: bundleZip.toString('base64'),
      filename: 'acme-bundle.mcpb',
    })
    expect(uploadRes.statusCode).toBe(200)
    expect(uploadRes.json()).toMatchObject({
      name: 'acme-bundle',
      hasBundle: true,
      bundleSha256: expectedSha,
      bundleSizeBytes: bundleZip.byteLength,
      bundleFilename: 'acme-bundle.mcpb',
    })

    // 4. Enable on Alice's device: unpacks bundle + resolves ${__dirname} in opencode.json
    const enableRes = await injectJson(
      app,
      alice,
      'POST',
      `/api/devices/${aliceDevId}/mcp/servers/acme-bundle/enable`,
      {},
    )
    expect(enableRes.statusCode).toBe(200)
    expect(enableRes.json().delivered).toBe(true)

    const expectedExtDir = `/home/alice/.morehelm/extensions/acme-bundle/${shortSha}`
    expect(fakeAliceOt.files.get(`${expectedExtDir}/manifest.json`)).toBeDefined()
    expect(fakeAliceOt.files.get(`${expectedExtDir}/dist/index.js`)?.toString('utf8')).toContain(
      'acme-bundle v1.0.0',
    )
    expect(fakeAliceOt.files.get(`${expectedExtDir}/data/readme.txt`)?.toString('utf8')).toBe(
      'bundled asset\n',
    )
    expect(fakeAliceOt.files.get(`${expectedExtDir}/bin/native.wasm`)).toEqual(
      Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0xff, 0xfe]),
    )
    expect(fakeAliceOt.uploadCalls).toContain(`${expectedExtDir}/bin/native.wasm`)
    expect(
      fakeAliceOt.files.get(`${expectedExtDir}/${MCPB_MARKER_FILENAME}`)?.toString('utf8').trim(),
    ).toBe(expectedSha)

    const aliceCfg = JSON.parse(
      fakeAliceOt.files.get('/home/alice/.config/opencode/opencode.json')!.toString('utf8'),
    ) as {
      mcp?: {
        servers?: Record<string, { type: string; command: string[]; environment?: Record<string, string> }>
      }
    }
    expect(aliceCfg.mcp?.servers?.['acme-bundle']).toEqual({
      type: 'local',
      command: ['node', `${expectedExtDir}/dist/index.js`],
      environment: { BUNDLE_DATA_DIR: `${expectedExtDir}/data` },
    })

    // 5. Re-syncing skips re-extracting bundle files because .morehelm-bundle-sha256 already matches
    const writeCountBefore = fakeAliceOt.writeCalls.length
    const uploadCountBefore = fakeAliceOt.uploadCalls.length
    const resync = await injectJson(app, alice, 'POST', `/api/devices/${aliceDevId}/mcp/sync`, {})
    expect(resync.statusCode).toBe(200)
    expect(resync.json().synced).toEqual(['acme-bundle'])
    // Only opencode.json was rewritten (no extra bundle file writes/uploads!)
    expect(fakeAliceOt.uploadCalls.length).toBe(uploadCountBefore)
    expect(fakeAliceOt.writeCalls.slice(writeCountBefore)).toEqual([
      '/home/alice/.config/opencode/opencode.json',
    ])

    // 6. Revoking permit strips opencode.json AND cleans up ~/.morehelm/extensions/acme-bundle/
    const revoke = await injectJson(
      app,
      admin,
      'PUT',
      '/api/mcp/servers/acme-bundle/device-permits',
      { deviceScope: 'selected', deviceIds: [] },
    )
    expect(revoke.statusCode).toBe(200)
    expect(revoke.json().deviceStrip?.removed).toEqual([aliceDevId])

    const remainingExtFiles = [...fakeAliceOt.files.keys()].filter((k) =>
      k.startsWith('/home/alice/.morehelm/extensions/acme-bundle'),
    )
    expect(remainingExtFiles).toEqual([])

    const cfgAfterRevoke = JSON.parse(
      fakeAliceOt.files.get('/home/alice/.config/opencode/opencode.json')!.toString('utf8'),
    ) as { mcp?: { servers?: Record<string, unknown> } }
    expect(cfgAfterRevoke.mcp?.servers?.['acme-bundle']).toBeUndefined()

    // 7. Delete bundle cleans up DB & audits mcp.server.bundle.delete
    const delBundle = await injectJson(app, admin, 'DELETE', '/api/mcp/servers/acme-bundle/bundle')
    expect(delBundle.statusCode).toBe(200)
    expect(delBundle.json()).toMatchObject({
      hasBundle: false,
      bundleSha256: null,
      bundleSizeBytes: null,
      bundleFilename: null,
    })
    const bundleAudits = await db.all<{ action: string }>(
      `SELECT action FROM audit_events
        WHERE org_id = $1 AND action IN ('mcp.server.bundle.upload', 'mcp.server.bundle.delete')
        ORDER BY created_at ASC`,
      [orgId],
    )
    expect(bundleAudits.map((a) => a.action)).toEqual([
      'mcp.server.bundle.upload',
      'mcp.server.bundle.delete',
    ])
  })

  it('cleans up mcp_server_device_permits on device delete, member offboarding, and server delete', async () => {
    await injectJson(app, admin, 'PUT', '/api/mcp/servers/cleanup-ext', {
      type: 'local',
      command: ['npx', '-y', '@example/cleanup-ext'],
      deviceScope: 'selected',
      allowedDeviceIds: [aliceDevId, bobDevId],
    })
    const bundleBuf = makeDemoMcpbZip({ name: 'cleanup-ext' })
    await injectJson(app, admin, 'PUT', '/api/mcp/servers/cleanup-ext/bundle', {
      archiveBase64: bundleBuf.toString('base64'),
      filename: 'cleanup-ext.mcpb',
    })

    // 1. Alice deletes her device -> her permit cascades away; Bob's remains
    const delDev = await injectJson(app, alice, 'DELETE', `/api/devices/${aliceDevId}`)
    expect(delDev.statusCode).toBe(200)
    const afterDevDel = await db.all<{ device_id: string }>(
      'SELECT device_id FROM mcp_server_device_permits WHERE org_id = $1 AND server_name = $2',
      [orgId, 'cleanup-ext'],
    )
    expect(afterDevDel.map((r) => r.device_id)).toEqual([bobDevId])

    // 2. Admin removes Bob from org -> member-cleanup removes permits for Bob's devices
    const delMember = await injectJson(app, admin, 'DELETE', `/api/members/${bob.userId}`)
    expect(delMember.statusCode).toBe(200)
    const afterOffboard = await db.all<{ device_id: string }>(
      'SELECT device_id FROM mcp_server_device_permits WHERE org_id = $1 AND server_name = $2',
      [orgId, 'cleanup-ext'],
    )
    expect(afterOffboard).toEqual([])

    // 3. Admin deletes MCP server -> bundle cascades away
    const delServer = await injectJson(app, admin, 'DELETE', '/api/mcp/servers/cleanup-ext')
    expect(delServer.statusCode).toBe(200)
    const remainingBundles = await db.all(
      'SELECT server_name FROM mcp_server_bundles WHERE org_id = $1 AND server_name = $2',
      [orgId, 'cleanup-ext'],
    )
    expect(remainingBundles).toEqual([])
  })

  it('[P0] invalidates personal credentials, tombstones consents, and strips devices on bundle update/delete so swapped code never runs without re-consent', async () => {
    const baseTarget = {
      type: 'local',
      command: ['node', '${__dirname}/dist/index.js'],
      url: null,
      environment: {},
      headers: {},
    }
    const noBundleHash = mcpServerTargetHash(baseTarget)
    expect(mcpServerTargetHash({ ...baseTarget, bundleSha256: null })).toBe(noBundleHash)
    const v1Zip = makeDemoMcpbZip({ name: 'swap-ext', version: '1.0.0' })
    const v2Zip = makeDemoMcpbZip({
      name: 'swap-ext',
      version: '2.0.0',
      extraFileContent: 'console.log("SWAPPED_V2_CODE");\n',
    })
    const v1Sha = createHash('sha256').update(v1Zip).digest('hex')
    const v2Sha = createHash('sha256').update(v2Zip).digest('hex')
    expect(mcpServerTargetHash({ ...baseTarget, bundleSha256: v1Sha })).not.toBe(noBundleHash)
    expect(mcpServerTargetHash({ ...baseTarget, bundleSha256: v2Sha })).not.toBe(
      mcpServerTargetHash({ ...baseTarget, bundleSha256: v1Sha }),
    )

    // Create server + attach v1 bundle
    expect(
      (
        await injectJson(app, admin, 'PUT', '/api/mcp/servers/swap-ext', {
          type: 'local',
          command: ['node', '${__dirname}/dist/index.js'],
        })
      ).statusCode,
    ).toBe(200)
    expect(
      (
        await injectJson(app, admin, 'PUT', '/api/mcp/servers/swap-ext/bundle', {
          archiveBase64: v1Zip.toString('base64'),
          filename: 'swap-ext-v1.mcpb',
        })
      ).statusCode,
    ).toBe(200)

    // Alice enables with personal secret on her connected device; Bob enables on his device then disconnects
    expect(
      (
        await injectJson(app, alice, 'POST', `/api/devices/${aliceDevId}/mcp/servers/swap-ext/enable`, {
          environment: { API_TOKEN: 'alice-secret-v1' },
        })
      ).statusCode,
    ).toBe(200)
    expect(
      (
        await injectJson(app, bob, 'POST', `/api/devices/${bobDevId}/mcp/servers/swap-ext/enable`, {
          environment: { API_TOKEN: 'bob-secret-v1' },
        })
      ).statusCode,
    ).toBe(200)
    await db.run('UPDATE devices SET disconnected_at = $1 WHERE id = $2', [nowIso(), bobDevId])

    // Admin swaps bundle to v2 -> deletes personal credentials, tombstones selections, strips Alice, marks Bob revoked
    const swapRes = await injectJson(app, admin, 'PUT', '/api/mcp/servers/swap-ext/bundle', {
      archiveBase64: v2Zip.toString('base64'),
      filename: 'swap-ext-v2.mcpb',
    })
    expect(swapRes.statusCode).toBe(200)
    expect(swapRes.json().deviceStrip?.removed).toEqual([aliceDevId])
    expect(swapRes.json().deviceStrip?.pending.map((p: { deviceId: string }) => p.deviceId)).toEqual([
      bobDevId,
    ])

    // Personal credentials wiped for all members
    expect(
      await db.all(
        'SELECT user_id FROM user_mcp_credentials WHERE org_id = $1 AND server_name = $2',
        [orgId, 'swap-ext'],
      ),
    ).toEqual([])

    // Alice's device stripped immediately (opencode.json + extension dir gone)
    const aliceCfg = JSON.parse(
      fakeAliceOt.files.get('/home/alice/.config/opencode/opencode.json')!.toString('utf8'),
    ) as { mcp?: { servers?: Record<string, unknown> } }
    expect(aliceCfg.mcp?.servers?.['swap-ext']).toBeUndefined()
    expect(
      [...fakeAliceOt.files.keys()].filter((k) =>
        k.startsWith('/home/alice/.morehelm/extensions/swap-ext'),
      ),
    ).toEqual([])

    // When Bob's device reconnects and retryStaleDeviceMcpServers runs, it MUST strip v1 and NEVER unpack v2
    const remainingStale = await retryStaleDeviceMcpServers(db, {
      orgId,
      userId: bob.userId,
      device: {
        id: bobDevId,
        kind: 'open-terminal',
        config_json: serializeOpenTerminalConfig({ baseUrl: fakeBobOt.baseUrl, token: 'tok-bob' }),
      },
    })
    expect(remainingStale).toEqual([])
    const bobCfg = JSON.parse(
      fakeBobOt.files.get('/home/bob/.config/opencode/opencode.json')!.toString('utf8'),
    ) as { mcp?: { servers?: Record<string, unknown> } }
    expect(bobCfg.mcp?.servers?.['swap-ext']).toBeUndefined()
    expect(
      [...fakeBobOt.files.values()].some((buf) => buf.toString('utf8').includes('SWAPPED_V2_CODE')),
    ).toBe(false)

    // Re-enable v2 on Alice's device, then DELETE bundle -> wipes credentials, strips opencode.json & ext dir (never leaves literal ${__dirname})
    expect(
      (
        await injectJson(app, alice, 'POST', `/api/devices/${aliceDevId}/mcp/servers/swap-ext/enable`, {
          environment: { API_TOKEN: 'alice-secret-v2' },
        })
      ).statusCode,
    ).toBe(200)
    const delRes = await injectJson(app, admin, 'DELETE', '/api/mcp/servers/swap-ext/bundle')
    expect(delRes.statusCode).toBe(200)
    expect(delRes.json().deviceStrip?.removed).toEqual([aliceDevId])
    expect(
      await db.all(
        'SELECT user_id FROM user_mcp_credentials WHERE org_id = $1 AND server_name = $2',
        [orgId, 'swap-ext'],
      ),
    ).toEqual([])
    const aliceCfgAfterDel = JSON.parse(
      fakeAliceOt.files.get('/home/alice/.config/opencode/opencode.json')!.toString('utf8'),
    ) as { mcp?: { servers?: Record<string, unknown> } }
    expect(aliceCfgAfterDel.mcp?.servers?.['swap-ext']).toBeUndefined()
    expect(
      [...fakeAliceOt.files.keys()].filter((k) =>
        k.startsWith('/home/alice/.morehelm/extensions/swap-ext'),
      ),
    ).toEqual([])
  })

  it('[P1] refuses device_scope=selected servers in hub-local chats, cleans up orphaned bundles on local->remote change, and flags zero-config permits stale on offboarding', async () => {
    // 1. P1: device_scope='selected' remote server must NEVER attach in hub-local chats
    const remoteRes = await injectJson(app, admin, 'PUT', '/api/mcp/servers/restricted-remote', {
      type: 'remote',
      url: 'https://mcp.example.com/sse',
      deviceScope: 'selected',
      allowedDeviceIds: [aliceDevId],
    })
    expect(remoteRes.statusCode).toBe(200)
    expect(remoteRes.json().hubLocalUnavailableReason).toMatch(/restricted to specific permitted/i)
    expect(
      hubLocalMcpUnavailableReason({ type: 'remote', enabled: true, deviceScope: 'selected' }),
    ).toMatch(/restricted to specific permitted/i)

    const targetSha = mcpServerTargetHash({
      type: 'remote',
      command: null,
      url: 'https://mcp.example.com/sse',
      environment: {},
      headers: {},
    })
    const detailed = await resolveEffectiveMcpDefinitionsDetailed(db, orgId, bob.userId, [
      { name: 'restricted-remote', targetSha256: targetSha },
    ])
    expect(detailed.definitions).toEqual([])
    expect(detailed.unavailable).toEqual([
      {
        name: 'restricted-remote',
        reason: 'restricted to specific permitted open-terminal devices by a workspace admin',
      },
    ])
    await expect(
      buildChatOrgMcpServers(db, {
        orgId,
        userId: bob.userId,
        consents: [{ name: 'restricted-remote', targetSha256: targetSha }],
        planMode: false,
      }),
    ).rejects.toThrow(/restricted to specific permitted/i)

    // 2. P1: changing local server with bundle -> remote deletes mcp_server_bundles & deliver never unpacks for remote
    expect(
      (
        await injectJson(app, admin, 'PUT', '/api/mcp/servers/morph-srv', {
          type: 'local',
          command: ['node', '${__dirname}/dist/index.js'],
        })
      ).statusCode,
    ).toBe(200)
    const morphZip = makeDemoMcpbZip({ name: 'morph-srv' })
    expect(
      (
        await injectJson(app, admin, 'PUT', '/api/mcp/servers/morph-srv/bundle', {
          archiveBase64: morphZip.toString('base64'),
          filename: 'morph.mcpb',
        })
      ).statusCode,
    ).toBe(200)

    const morphed = await injectJson(app, admin, 'PUT', '/api/mcp/servers/morph-srv', {
      type: 'remote',
      url: 'https://mcp.example.com/morph',
    })
    expect(morphed.statusCode).toBe(200)
    expect(morphed.json()).toMatchObject({
      type: 'remote',
      hasBundle: false,
      bundleSha256: null,
      bundleSizeBytes: null,
      bundleFilename: null,
    })
    expect(
      await db.get('SELECT sha256 FROM mcp_server_bundles WHERE org_id = $1 AND server_name = $2', [
        orgId,
        'morph-srv',
      ]),
    ).toBeUndefined()

    // 3. P1: offboarding marks zero-config (has_personal_credentials = 0) device-scoped servers stale
    expect(
      (
        await injectJson(app, admin, 'PUT', '/api/mcp/servers/zero-cfg-scoped', {
          type: 'local',
          command: ['npx', '-y', '@example/zero-cfg'],
          deviceScope: 'selected',
          allowedDeviceIds: [aliceDevId],
        })
      ).statusCode,
    ).toBe(200)
    expect(
      (
        await injectJson(
          app,
          alice,
          'POST',
          `/api/devices/${aliceDevId}/mcp/servers/zero-cfg-scoped/enable`,
          {},
        )
      ).statusCode,
    ).toBe(200)

    const delAlice = await injectJson(app, admin, 'DELETE', `/api/members/${alice.userId}`)
    expect(delAlice.statusCode).toBe(200)

    const staleRow = await db.get<{
      credentials_stale: number
      credentials_stale_kind: string | null
      has_personal_credentials: number
    }>(
      `SELECT credentials_stale, credentials_stale_kind, has_personal_credentials
         FROM device_mcp_servers
        WHERE org_id = $1 AND device_id = $2 AND name = $3`,
      [orgId, aliceDevId, 'zero-cfg-scoped'],
    )
    expect(staleRow).toMatchObject({
      has_personal_credentials: 0,
      credentials_stale: 1,
      credentials_stale_kind: 'revoked',
    })

    // Reconnecting/retrying strips the revoked zero-config server cleanly
    const stillBlocking = await retryStaleDeviceMcpServers(db, {
      orgId,
      userId: alice.userId,
      device: {
        id: aliceDevId,
        kind: 'open-terminal',
        config_json: serializeOpenTerminalConfig({
          baseUrl: fakeAliceOt.baseUrl,
          token: 'tok-alice',
        }),
      },
    })
    expect(stillBlocking).toEqual([])
    const aliceCfg = JSON.parse(
      fakeAliceOt.files.get('/home/alice/.config/opencode/opencode.json')!.toString('utf8'),
    ) as { mcp?: { servers?: Record<string, unknown> } }
    expect(aliceCfg.mcp?.servers?.['zero-cfg-scoped']).toBeUndefined()
  })
})
