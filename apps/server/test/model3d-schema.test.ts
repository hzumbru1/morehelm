/**
 * Schema v57, shared `model3d` manifest/blob helpers, org-scoped `artifact_blobs`
 * persistence, Open Terminal binary file reads, and `morehelm-cad` MCP grant registry tests.
 */
import { createHash } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ARTIFACT_COMMENT_ANCHOR_KINDS,
  ARTIFACT_LANGUAGES,
  MAX_MODEL3D_SCRIPT_LENGTH,
  RICH_ARTIFACT_KINDS,
  artifactFilename,
  artifactKindForLanguage,
  artifactTitle,
  collectModel3dBlobIds,
  isRichArtifactKind,
  isValidModel3dParamName,
  parseModel3dManifest,
  type ArtifactCommentAnchorKind,
  type Model3dManifest,
} from '@morehelm/shared'
import {
  CAD_MCP_PATH,
  CAD_MCP_PROMPT_GUIDANCE,
  CAD_MCP_SERVER_NAME,
  CAD_MCP_TOOLS,
  createCadMcpRegistry,
  readCadMcpBearerToken,
  revokeCadMcpGrantsForConversation,
  revokeCadMcpGrantsForDevice,
  revokeCadMcpGrantsForOrg,
  revokeCadMcpGrantsForUser,
} from '../src/cad-mcp.js'
import { SCHEMA_VERSION, migrate, newId, nowIso, type Db } from '../src/db.js'
import {
  OpenTerminalRequestError,
  readOpenTerminalBinaryFile,
  type OpenTerminalConfig,
} from '../src/device/open-terminal.js'
import {
  MAX_ARTIFACT_BLOB_BYTES,
  createRichArtifact,
  getArtifactBlob,
  getRichArtifactDetail,
  storeArtifactBlob,
  validateRichArtifactContent,
} from '../src/rich-artifacts.js'
import { BadRequestError } from '../src/tenancy.js'
import { createTestDb } from './helpers/db.js'

function sampleManifest(overrides: Partial<Model3dManifest> = {}): Model3dManifest {
  return {
    schema: 'morehelm.model3d.v1',
    title: 'Parametric Enclosure',
    source: {
      engine: 'build123d',
      script: 'from build123d import *\nresult = Box(PARAMS["w"], PARAMS["d"], PARAMS["h"])',
      parameters: [
        { name: 'w', label: 'Width', value: 80, min: 20, max: 200, step: 1, unit: 'mm' },
        { name: 'd', label: 'Depth', value: 50, min: 20, max: 150, step: 0.5, unit: 'mm' },
      ],
    },
    geometry: {
      glbBlobId: 'blob-glb-1',
      stepBlobId: 'blob-step-1',
      stlBlobId: 'blob-stl-1',
      threemfBlobId: 'blob-3mf-1',
      boundsMm: { x: 80, y: 50, z: 30 },
      parts: [
        { id: 'body', name: 'Main Body', boundsMm: { x: 80, y: 50, z: 25 } },
        { id: 'lid', name: 'Top Lid' },
      ],
      triangleCount: 1248,
    },
    previewPngBlobIds: ['blob-png-iso', 'blob-png-front'],
    ...overrides,
  }
}

async function seedOrgAndUser(db: Db, suffix: string): Promise<{ orgId: string; userId: string }> {
  const now = nowIso()
  const orgId = newId()
  const userId = newId()
  await db.run(
    'INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4)',
    [orgId, `Org ${suffix}`, `org-${suffix}-${orgId.slice(0, 6)}`, now],
  )
  await db.run(
    'INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)',
    [userId, `${suffix}-${userId.slice(0, 6)}@example.com`, `User ${suffix}`, 'hash', now],
  )
  return { orgId, userId }
}

describe('shared model3d manifest, kinds, and helpers', () => {
  it('registers model3d across ArtifactKind, RichArtifactKind, languages, filenames, and anchor kinds', () => {
    expect(RICH_ARTIFACT_KINDS).toContain('model3d')
    expect(isRichArtifactKind('model3d')).toBe(true)
    expect(isRichArtifactKind('unknown')).toBe(false)
    expect(ARTIFACT_LANGUAGES.model3d).toBe('model3d')
    expect(artifactKindForLanguage('model3d')).toBe('model3d')
    expect(artifactFilename({ title: 'Raspberry Pi Case!', language: 'model3d' })).toBe(
      'raspberry-pi-case.model3d.json',
    )
    const anchorKind: ArtifactCommentAnchorKind = 'model3d_point'
    expect(ARTIFACT_COMMENT_ANCHOR_KINDS).toContain(anchorKind)

    const manifestJson = JSON.stringify(sampleManifest({ title: 'Motor Mount' }))
    expect(artifactTitle('model3d', 'model3d', manifestJson, 0)).toBe('Motor Mount')
    expect(artifactTitle('model3d', 'model3d', '{not-json', 0)).toBe('Model3d 1')
  })

  it('parseModel3dManifest validates valid manifests across all supported engines', () => {
    const full = sampleManifest()
    const parsed = parseModel3dManifest(JSON.stringify(full))
    expect(parsed).toEqual(full)

    for (const engine of ['build123d', 'openscad', 'solidworks', 'autodesk', 'external'] as const) {
      const minimal: Model3dManifest = {
        schema: 'morehelm.model3d.v1',
        title: `Part (${engine})`,
        source: {
          engine,
          sourcePath: 'C:\\CAD Exports\\Assembly 1\\Bracket.STEP',
        },
        geometry: {
          glbBlobId: `glb-${engine}`,
        },
      }
      expect(parseModel3dManifest(JSON.stringify(minimal))).toEqual(minimal)
    }
  })

  it('parseModel3dManifest rejects malformed JSON, bad schema, invalid parameters, and oversized scripts', () => {
    expect(parseModel3dManifest('')).toBeNull()
    expect(parseModel3dManifest('not json')).toBeNull()
    expect(parseModel3dManifest('[]')).toBeNull()

    const badSchema = { ...sampleManifest(), schema: 'morehelm.model3d.v2' }
    expect(parseModel3dManifest(JSON.stringify(badSchema))).toBeNull()

    const emptyTitle = { ...sampleManifest(), title: '   ' }
    expect(parseModel3dManifest(JSON.stringify(emptyTitle))).toBeNull()

    const badEngine = {
      ...sampleManifest(),
      source: { ...sampleManifest().source, engine: 'blender' },
    }
    expect(parseModel3dManifest(JSON.stringify(badEngine))).toBeNull()

    const missingGlb = {
      ...sampleManifest(),
      geometry: { ...sampleManifest().geometry, glbBlobId: '   ' },
    }
    expect(parseModel3dManifest(JSON.stringify(missingGlb))).toBeNull()

    const oversizedScript = {
      ...sampleManifest(),
      source: {
        engine: 'build123d' as const,
        script: 'x'.repeat(MAX_MODEL3D_SCRIPT_LENGTH + 1),
      },
    }
    expect(parseModel3dManifest(JSON.stringify(oversizedScript))).toBeNull()

    // Exact boundary script length succeeds.
    const exactScript = {
      ...sampleManifest(),
      source: {
        engine: 'build123d' as const,
        script: 'x'.repeat(MAX_MODEL3D_SCRIPT_LENGTH),
      },
    }
    expect(parseModel3dManifest(JSON.stringify(exactScript))?.source.script?.length).toBe(
      MAX_MODEL3D_SCRIPT_LENGTH,
    )

    // Parameter out-of-range, non-positive step, min > max, duplicate names.
    const badParamsCases = [
      [{ name: 'w', label: 'Width', value: 250, min: 20, max: 200, step: 1 }],
      [{ name: 'w', label: 'Width', value: 10, min: 20, max: 200, step: 1 }],
      [{ name: 'w', label: 'Width', value: 50, min: 100, max: 20, step: 1 }],
      [{ name: 'w', label: 'Width', value: 50, min: 20, max: 200, step: 0 }],
      [{ name: 'w', label: 'Width', value: 50, min: 20, max: 200, step: -1 }],
      [
        { name: 'w', label: 'Width 1', value: 50, min: 20, max: 200, step: 1 },
        { name: 'w', label: 'Width 2', value: 60, min: 20, max: 200, step: 1 },
      ],
      [{ name: 'wall-thickness', label: 'Wall', value: 50, min: 20, max: 200, step: 1 }],
      [{ name: 'has space', label: 'Space', value: 50, min: 20, max: 200, step: 1 }],
      [{ name: '1startsWithDigit', label: 'Digit', value: 50, min: 20, max: 200, step: 1 }],
      [{ name: 'constructor', label: 'Proto', value: 50, min: 20, max: 200, step: 1 }],
      [{ name: 'prototype', label: 'Proto', value: 50, min: 20, max: 200, step: 1 }],
      [{ name: '__proto__', label: 'Proto', value: 50, min: 20, max: 200, step: 1 }],
      [{ name: 'a'.repeat(65), label: 'Too long', value: 50, min: 20, max: 200, step: 1 }],
    ]
    expect(isValidModel3dParamName('wall_thickness_1')).toBe(true)
    expect(isValidModel3dParamName('a'.repeat(64))).toBe(true)
    expect(isValidModel3dParamName('wall-thickness')).toBe(false)
    expect(isValidModel3dParamName('constructor')).toBe(false)
    expect(isValidModel3dParamName('prototype')).toBe(false)
    expect(isValidModel3dParamName('__proto__')).toBe(false)
    for (const parameters of badParamsCases) {
      const m = {
        ...sampleManifest(),
        source: { engine: 'build123d' as const, parameters },
      }
      expect(parseModel3dManifest(JSON.stringify(m))).toBeNull()
    }

    // Negative bounds or non-integer triangle count.
    const badBounds = {
      ...sampleManifest(),
      geometry: { ...sampleManifest().geometry, boundsMm: { x: -1, y: 10, z: 10 } },
    }
    expect(parseModel3dManifest(JSON.stringify(badBounds))).toBeNull()

    const badTriangles = {
      ...sampleManifest(),
      geometry: { ...sampleManifest().geometry, triangleCount: 12.5 },
    }
    expect(parseModel3dManifest(JSON.stringify(badTriangles))).toBeNull()
  })

  it('collectModel3dBlobIds collects glb, optional exports, and preview png blob IDs', () => {
    const allIds = collectModel3dBlobIds(sampleManifest())
    expect([...allIds].sort()).toEqual(
      ['blob-3mf-1', 'blob-glb-1', 'blob-png-front', 'blob-png-iso', 'blob-step-1', 'blob-stl-1'].sort(),
    )

    const minimalIds = collectModel3dBlobIds({
      schema: 'morehelm.model3d.v1',
      title: 'Minimal',
      source: { engine: 'external' },
      geometry: { glbBlobId: 'only-glb' },
    })
    expect([...minimalIds]).toEqual(['only-glb'])
  })
})

describe('schema v57 artifact_blobs, model3d rich artifacts, and model3d_point comments', () => {
  it('creates artifact_blobs, widens CHECK constraints idempotently, and survives re-migration with model3d rows', async () => {
    const db = await createTestDb()
    try {
      expect(SCHEMA_VERSION).toBe('74')

      const migrations = await db.all<{ version: string }>(
        'SELECT version FROM schema_migrations ORDER BY version',
      )
      expect(migrations.map((row) => row.version)).toContain(SCHEMA_VERSION)

      const index = await db.get<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes
          WHERE schemaname = 'public' AND tablename = 'artifact_blobs' AND indexname = 'idx_artifact_blobs_org_id'`,
      )
      expect(index?.indexname).toBe('idx_artifact_blobs_org_id')

      const { orgId, userId } = await seedOrgAndUser(db, 'schema')
      const manifestJson = JSON.stringify(sampleManifest())

      // Store a model3d rich artifact and a model3d_point comment.
      const artifact = await createRichArtifact(db, {
        orgId,
        kind: 'model3d',
        title: 'Parametric Enclosure',
        content: validateRichArtifactContent('model3d', manifestJson),
        origin: 'user',
        createdBy: userId,
      })
      expect(artifact).not.toBeNull()
      expect(artifact?.kind).toBe('model3d')

      const fetched = await getRichArtifactDetail(db, orgId, artifact!.id)
      expect(fetched?.kind).toBe('model3d')
      expect(parseModel3dManifest(fetched!.content)).toEqual(sampleManifest())

      const commentId = newId()
      const now = nowIso()
      await db.run(
        `INSERT INTO artifact_comments
           (id, org_id, artifact_id, author_user_id, anchor_kind, anchor_ref, anchor_quote, body, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'model3d_point', 'part:body@12.5,4.0,8.2', 'Main Body', '@ai add a 3mm fillet here', 'open', $5, $5)`,
        [commentId, orgId, artifact!.id, userId, now],
      )
      const comment = await db.get<{ anchor_kind: string; anchor_ref: string }>(
        'SELECT anchor_kind, anchor_ref FROM artifact_comments WHERE id = $1',
        [commentId],
      )
      expect(comment).toEqual({
        anchor_kind: 'model3d_point',
        anchor_ref: 'part:body@12.5,4.0,8.2',
      })

      // Invalid anchor_kind and rich_artifacts.kind are rejected by CHECK constraints.
      await expect(
        db.run(
          `INSERT INTO artifact_comments
             (id, org_id, artifact_id, author_user_id, anchor_kind, body, status, created_at, updated_at)
           VALUES ($1, $2, $3, $4, 'invalid_anchor', 'nope', 'open', $5, $5)`,
          [newId(), orgId, artifact!.id, userId, now],
        ),
      ).rejects.toThrow()

      await expect(
        db.run(
          `INSERT INTO rich_artifacts (id, org_id, kind, title, origin, current_version, created_at, updated_at)
           VALUES ($1, $2, 'invalid_kind', 'Bad', 'user', 1, $3, $3)`,
          [newId(), orgId, now],
        ),
      ).rejects.toThrow()

      // Re-running migrate(db) with existing model3d + model3d_point rows must stay idempotent!
      await migrate(db)

      // Simulating an upgraded v56 database whose constraints lacked model3d / model3d_point.
      await db.run('DELETE FROM artifact_comments WHERE id = $1', [commentId])
      await db.run('DELETE FROM rich_artifacts WHERE id = $1', [artifact!.id])
      await db.exec(`
        ALTER TABLE rich_artifacts DROP CONSTRAINT IF EXISTS rich_artifacts_kind_check;
        ALTER TABLE rich_artifacts
          ADD CONSTRAINT rich_artifacts_kind_check CHECK (kind IN ('document', 'sheet', 'slides', 'app'));
        ALTER TABLE artifact_comments DROP CONSTRAINT IF EXISTS artifact_comments_anchor_kind_check;
        ALTER TABLE artifact_comments
          ADD CONSTRAINT artifact_comments_anchor_kind_check CHECK (anchor_kind IN ('document_lines', 'sheet_range', 'general'));
      `)
      await migrate(db)
      const upgraded = await createRichArtifact(db, {
        orgId,
        kind: 'model3d',
        title: 'Post-upgrade Model',
        content: manifestJson,
        origin: 'run',
        createdBy: userId,
      })
      expect(upgraded?.kind).toBe('model3d')
    } finally {
      await db.close()
    }
  })

  it('validateRichArtifactContent rejects invalid model3d manifests with BadRequestError', () => {
    expect(() => validateRichArtifactContent('model3d', '{"schema":"wrong"}')).toThrow(BadRequestError)
    expect(() => validateRichArtifactContent('model3d', 'not-json')).toThrow(BadRequestError)
    const valid = JSON.stringify(sampleManifest())
    expect(validateRichArtifactContent('model3d', valid)).toBe(valid)
  })

  it('storeArtifactBlob & getArtifactBlob preserve raw binary bytes, enforce 25 MiB cap, and isolate orgs', async () => {
    const db = await createTestDb()
    try {
      const orgA = await seedOrgAndUser(db, 'orgA')
      const orgB = await seedOrgAndUser(db, 'orgB')

      // Binary payload with glTF magic + NULs + invalid UTF-8 sequences (0x80, 0xc0, 0xfe, 0xff).
      const rawBytes = Buffer.from([
        0x67, 0x6c, 0x54, 0x46, 0x02, 0x00, 0x00, 0x00,
        0x00, 0x80, 0xc0, 0xaf, 0xfe, 0xff, 0x13, 0x37,
      ])
      const stored = await storeArtifactBlob(db, {
        orgId: orgA.orgId,
        mimeType: 'model/gltf-binary',
        filename: 'enclosure.glb',
        data: rawBytes,
        createdBy: orgA.userId,
      })

      expect(stored.byteLength).toBe(rawBytes.length)
      expect(stored.sha256).toBe(createHash('sha256').update(rawBytes).digest('hex'))
      expect(stored.data.equals(rawBytes)).toBe(true)

      // Same org reads back identical bytes.
      const loaded = await getArtifactBlob(db, orgA.orgId, stored.id)
      expect(loaded).toBeDefined()
      expect(loaded!.id).toBe(stored.id)
      expect(loaded!.orgId).toBe(orgA.orgId)
      expect(loaded!.mimeType).toBe('model/gltf-binary')
      expect(loaded!.filename).toBe('enclosure.glb')
      expect(loaded!.byteLength).toBe(rawBytes.length)
      expect(loaded!.sha256).toBe(stored.sha256)
      expect(loaded!.data.equals(rawBytes)).toBe(true)

      // Cross-org lookup returns undefined (strict org_id predicate).
      expect(await getArtifactBlob(db, orgB.orgId, stored.id)).toBeUndefined()

      // Empty and >25 MiB blobs are rejected before hitting DB.
      await expect(
        storeArtifactBlob(db, {
          orgId: orgA.orgId,
          mimeType: 'model/gltf-binary',
          filename: 'empty.glb',
          data: Buffer.alloc(0),
        }),
      ).rejects.toThrow(BadRequestError)

      await expect(
        storeArtifactBlob(db, {
          orgId: orgA.orgId,
          mimeType: 'model/gltf-binary',
          filename: 'huge.glb',
          data: Buffer.alloc(MAX_ARTIFACT_BLOB_BYTES + 1),
        }),
      ).rejects.toThrow(BadRequestError)

      // Deleting the org cascades to artifact_blobs.
      await db.run('DELETE FROM orgs WHERE id = $1', [orgA.orgId])
      expect(await getArtifactBlob(db, orgA.orgId, stored.id)).toBeUndefined()
    } finally {
      await db.close()
    }
  })
})

describe('readOpenTerminalBinaryFile', () => {
  const servers: http.Server[] = []

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop()!
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  })

  async function startFakeOpenTerminal(
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  ): Promise<OpenTerminalConfig> {
    const server = http.createServer(handler)
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as AddressInfo).port
    return { baseUrl: `http://127.0.0.1:${port}`, token: 'secret-device-token-123' }
  }

  it('preserves raw binary bytes without UTF-8 loss and passes Windows/spaced paths cleanly', async () => {
    const payload = Buffer.from([
      0x67, 0x6c, 0x54, 0x46, 0x02, 0x00, 0x00, 0x00,
      0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28, 0xa0, 0xa1,
    ])
    let seenAuth = ''
    let seenPath = ''
    const config = await startFakeOpenTerminal((req, res) => {
      seenAuth = req.headers.authorization ?? ''
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      seenPath = url.searchParams.get('path') ?? ''
      res.writeHead(200, { 'content-type': 'model/gltf-binary' })
      res.end(payload)
    })

    const winPath = 'C:\\SolidWorks Exports\\Assembly 1\\Housing Rev B.glb'
    const result = await readOpenTerminalBinaryFile(config, winPath, 1024)
    expect(seenAuth).toBe('Bearer secret-device-token-123')
    expect(seenPath).toBe(winPath)
    expect(Buffer.isBuffer(result)).toBe(true)
    expect(result.equals(payload)).toBe(true)
  })

  it('decodes JSON base64 envelopes and plain JSON text (e.g. STEP files)', async () => {
    const rawBinary = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0x81, 0x99])
    const stepText = 'ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n'
    const config = await startFakeOpenTerminal((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const path = url.searchParams.get('path') ?? ''
      res.writeHead(200, { 'content-type': 'application/json' })
      if (path.endsWith('.3mf')) {
        res.end(JSON.stringify({ path, encoding: 'base64', content: rawBinary.toString('base64') }))
      } else if (path.endsWith('.stl')) {
        res.end(JSON.stringify({ path, data_base64: rawBinary.toString('base64') }))
      } else {
        res.end(JSON.stringify({ path, content: stepText }))
      }
    })

    expect((await readOpenTerminalBinaryFile(config, '/work/part.3mf', 1024)).equals(rawBinary)).toBe(true)
    expect((await readOpenTerminalBinaryFile(config, '/work/part.stl', 1024)).equals(rawBinary)).toBe(true)
    expect((await readOpenTerminalBinaryFile(config, '/work/part.step', 1024)).toString('utf8')).toBe(stepText)
  })

  it('enforces maxBytes strictly on raw binary streams and JSON base64 payloads', async () => {
    const config = await startFakeOpenTerminal((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const path = url.searchParams.get('path') ?? ''
      if (path === '/big-binary.glb') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.write(Buffer.alloc(60, 0xaa))
        res.end(Buffer.alloc(60, 0xbb))
        return
      }
      if (path === '/big-json.3mf') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ encoding: 'base64', content: Buffer.alloc(120, 0xcc).toString('base64') }))
        return
      }
      if (path === '/missing.step') {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ detail: 'not found' }))
        return
      }
      res.writeHead(401, { 'content-type': 'text/plain' })
      res.end('rejected secret-device-token-123')
    })

    await expect(readOpenTerminalBinaryFile(config, '/big-binary.glb', 100)).rejects.toMatchObject({
      name: 'OpenTerminalRequestError',
      kind: 'too_large',
    })
    await expect(readOpenTerminalBinaryFile(config, '/big-json.3mf', 100)).rejects.toMatchObject({
      name: 'OpenTerminalRequestError',
      kind: 'too_large',
    })
    await expect(readOpenTerminalBinaryFile(config, '/missing.step', 100)).rejects.toMatchObject({
      name: 'OpenTerminalRequestError',
      kind: 'not_found',
    })

    try {
      await readOpenTerminalBinaryFile(config, '/unauth.step', 100)
      expect.unreachable('expected 401 to throw')
    } catch (err) {
      expect(err).toBeInstanceOf(OpenTerminalRequestError)
      expect((err as OpenTerminalRequestError).kind).toBe('upstream')
      expect((err as Error).message).not.toContain('secret-device-token-123')
    }

    await expect(readOpenTerminalBinaryFile(config, '', 100)).rejects.toMatchObject({
      kind: 'bad_request',
    })
    await expect(readOpenTerminalBinaryFile(config, '/bad\0path', 100)).rejects.toMatchObject({
      kind: 'bad_request',
    })
    await expect(readOpenTerminalBinaryFile(config, '/ok.glb', 0)).rejects.toMatchObject({
      kind: 'bad_request',
    })
  })

  it('fetches raw binary .glb and Latin-1 .step via GET /files/view?preview=false first (avoiding Open Terminal 0.18.9 /files/read HTTP 415) and falls back to /files/read ONLY on HTTP 404', async () => {
    const glbBytes = Buffer.from([
      0x67, 0x6c, 0x54, 0x46, 0x02, 0x00, 0x00, 0x00,
      0x20, 0x00, 0x00, 0x00, 0x00, 0xff, 0xfe, 0x80,
    ])
    const latin1Step = Buffer.concat([
      Buffer.from('ISO-10303-21;\n/* SolidWorks ', 'latin1'),
      Buffer.from([0xd8, 0xb0, 0xb1]), // Ø ° ± (invalid UTF-8)
      Buffer.from(' */\nEND-ISO-10303-21;\n', 'latin1'),
    ])
    const seenRequests: Array<{ pathname: string; path: string | null; preview: string | null }> = []
    const ot0189 = await startFakeOpenTerminal((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      seenRequests.push({
        pathname: url.pathname,
        path: url.searchParams.get('path'),
        preview: url.searchParams.get('preview'),
      })
      if (url.pathname === '/files/view') {
        const p = url.searchParams.get('path') ?? ''
        if (p === '/error-415.glb') {
          res.writeHead(415, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ detail: 'Unsupported binary file type' }))
          return
        }
        if (p.endsWith('.glb')) {
          res.writeHead(200, { 'content-type': 'model/gltf-binary' })
          res.end(glbBytes)
          return
        }
        if (p.endsWith('.step')) {
          res.writeHead(200, { 'content-type': 'application/octet-stream' })
          res.end(latin1Step)
          return
        }
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ detail: 'Not found' }))
        return
      }
      if (url.pathname === '/files/read') {
        // Real Open Terminal 0.18.9 rejects binary .glb and Latin-1 .step with HTTP 415 on /files/read.
        res.writeHead(415, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ detail: 'Unsupported binary file type' }))
        return
      }
      res.writeHead(404)
      res.end()
    })

    const gotGlb = await readOpenTerminalBinaryFile(ot0189, '/cad/bracket.glb', 1024)
    expect(gotGlb.equals(glbBytes)).toBe(true)
    const gotStep = await readOpenTerminalBinaryFile(ot0189, '/cad/housing.step', 1024)
    expect(gotStep.equals(latin1Step)).toBe(true)
    expect(seenRequests).toEqual([
      { pathname: '/files/view', path: '/cad/bracket.glb', preview: 'false' },
      { pathname: '/files/view', path: '/cad/housing.step', preview: 'false' },
    ])

    // Non-404 status on /files/view (e.g. 415) must NOT fall back to /files/read.
    seenRequests.length = 0
    await expect(readOpenTerminalBinaryFile(ot0189, '/error-415.glb', 1024)).rejects.toMatchObject({
      name: 'OpenTerminalRequestError',
      kind: 'bad_request',
    })
    expect(seenRequests).toEqual([
      { pathname: '/files/view', path: '/error-415.glb', preview: 'false' },
    ])

    // Legacy/mock server without /files/view (404) falls back cleanly to /files/read.
    const legacyRequests: string[] = []
    const legacyServer = await startFakeOpenTerminal((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      legacyRequests.push(url.pathname)
      if (url.pathname === '/files/view') {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ detail: 'Not Found' }))
        return
      }
      if (url.pathname === '/files/read') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(glbBytes)
        return
      }
      res.writeHead(404)
      res.end()
    })

    const legacyGot = await readOpenTerminalBinaryFile(legacyServer, '/legacy/part.glb', 1024)
    expect(legacyGot.equals(glbBytes)).toBe(true)
    expect(legacyRequests).toEqual(['/files/view', '/files/read'])
  })
})

describe('createCadMcpRegistry and CAD MCP constants', () => {
  it('exports MCP path, server name, prompt guidance, and JSON-schema tool definitions', () => {
    expect(CAD_MCP_PATH).toBe('/api/cad/mcp')
    expect(CAD_MCP_SERVER_NAME).toBe('morehelm-cad')
    expect(CAD_MCP_PROMPT_GUIDANCE).toContain('cad_run_build123d')
    expect(CAD_MCP_PROMPT_GUIDANCE).toContain('cad_ingest_model')
    expect(CAD_MCP_TOOLS.map((t) => t.name)).toEqual(['cad_run_build123d', 'cad_ingest_model', 'cad_get_model'])
    for (const tool of CAD_MCP_TOOLS) {
      expect(tool.inputSchema).toMatchObject({ type: 'object', additionalProperties: false })
    }
    const buildTool = CAD_MCP_TOOLS.find((t) => t.name === 'cad_run_build123d')!
    const props = buildTool.inputSchema.properties as Record<string, any>
    expect(props.parameters.items.properties.name).toMatchObject({
      type: 'string',
      minLength: 1,
      maxLength: 64,
      pattern: '^[A-Za-z][A-Za-z0-9_]{0,63}$',
    })
  })

  it('manages SHA-256-hashed run grants, TTL expiry, scoped revocations, and bearer parsing', () => {
    let clock = 1_000_000
    const registry = createCadMcpRegistry({ now: () => clock })

    const g1 = registry.issueGrant({
      orgId: 'org-1',
      userId: 'user-1',
      deviceId: 'dev-1',
      conversationId: 'conv-1',
      projectId: 'proj-1',
      runId: 'run-1',
      ttlMs: 5_000,
    })
    const g2 = registry.issueGrant({
      orgId: 'org-1',
      userId: 'user-1',
      deviceId: 'dev-2',
      conversationId: 'conv-2',
      runId: 'run-2',
      ttlMs: 60_000,
    })
    const g3 = registry.issueGrant({
      orgId: 'org-1',
      userId: 'user-2',
      deviceId: 'dev-3',
      conversationId: 'conv-3',
      runId: 'run-3',
      ttlMs: 60_000,
    })
    const g4 = registry.issueGrant({
      orgId: 'org-2',
      userId: 'user-9',
      deviceId: 'dev-9',
      conversationId: 'conv-9',
      runId: 'run-9',
      ttlMs: 60_000,
    })

    expect(registry.activeCount()).toBe(4)
    expect(registry.resolveGrant(g1.token)).toMatchObject({
      orgId: 'org-1',
      userId: 'user-1',
      deviceId: 'dev-1',
      conversationId: 'conv-1',
      projectId: 'proj-1',
      runId: 'run-1',
    })
    expect(registry.resolveGrant('')).toBeNull()
    expect(registry.resolveGrant('nonexistent-token')).toBeNull()

    // Bearer header parser accepts valid tokens and rejects malformed/control headers.
    expect(readCadMcpBearerToken(`Bearer ${g1.token}`)).toBe(g1.token)
    expect(readCadMcpBearerToken(`bearer ${g1.token}`)).toBe(g1.token)
    expect(readCadMcpBearerToken('Basic abcdefghijklmnop')).toBeNull()
    expect(readCadMcpBearerToken('Bearer short')).toBeNull()
    expect(readCadMcpBearerToken(`Bearer ${g1.token}\r\nX-Inject: 1`)).toBeNull()

    // Expiry via clock advance invalidates g1 only.
    clock += 5_001
    expect(registry.resolveGrant(g1.token)).toBeNull()
    expect(registry.activeCount()).toBe(3)

    // Scoped revocations: conversation, user, device, org, and revokeAll.
    expect(revokeCadMcpGrantsForConversation('org-1', 'conv-2')).toBe(1)
    expect(registry.resolveGrant(g2.token)).toBeNull()
    expect(registry.activeCount()).toBe(2)

    const g5 = registry.issueGrant({
      orgId: 'org-1',
      userId: 'user-2',
      deviceId: 'dev-3',
      conversationId: 'conv-5',
      runId: 'run-5',
    })
    expect(revokeCadMcpGrantsForDevice('org-1', 'dev-3')).toBe(2)
    expect(registry.resolveGrant(g3.token)).toBeNull()
    expect(registry.resolveGrant(g5.token)).toBeNull()

    const g6 = registry.issueGrant({
      orgId: 'org-2',
      userId: 'user-9',
      conversationId: 'conv-10',
      runId: 'run-10',
    })
    expect(revokeCadMcpGrantsForUser('org-2', 'user-9')).toBe(2)
    expect(registry.resolveGrant(g4.token)).toBeNull()
    expect(registry.resolveGrant(g6.token)).toBeNull()

    const g7 = registry.issueGrant({
      orgId: 'org-3',
      userId: 'u3',
      conversationId: 'c3',
      runId: 'r3',
    })
    const g8 = registry.issueGrant({
      orgId: 'org-4',
      userId: 'u4',
      conversationId: 'c4',
      runId: 'r4',
    })
    expect(revokeCadMcpGrantsForOrg('org-3')).toBe(1)
    expect(registry.resolveGrant(g7.token)).toBeNull()
    expect(registry.resolveGrant(g8.token)).not.toBeNull()

    // Direct revoke() handle and revokeGrant() are idempotent.
    g8.revoke()
    g8.revoke()
    expect(registry.revokeGrant(g8.token)).toBe(false)
    expect(registry.activeCount()).toBe(0)

    const g9 = registry.issueGrant({
      orgId: 'org-5',
      userId: 'u5',
      conversationId: 'c5',
      runId: 'r5',
    })
    expect(registry.revokeGrant(g9.token)).toBe(true)
    expect(registry.resolveGrant(g9.token)).toBeNull()

    registry.issueGrant({ orgId: 'org-6', userId: 'u6', conversationId: 'c6', runId: 'r6' })
    registry.revokeAll()
    expect(registry.activeCount()).toBe(0)
  })
})
