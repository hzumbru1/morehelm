/**
 * Integration tests for Plan 2 Task 3:
 * - Artifact blob serving + cross-org / cross-artifact IDOR 404 guards (Review Focus #4)
 * - Parametric model3d rebuilds (`POST /api/artifacts/:id/rebuild`)
 * - Direct 3D import (`POST /api/artifacts/import-3d`) + magic-byte validation (Review Focus #2)
 * - Model3d exports (`GET /api/artifacts/:id/export?format=glb|step|stl|3mf|py|source`)
 * - Run-scoped `overseeker-cad` MCP bridge (`POST`/`DELETE /api/cad/mcp`):
 *   `cad_run_build123d`, `cad_ingest_model` with SolidWorks/Autodesk Windows STEP path + non-UTF8 header
 *   via fake Open Terminal (Review Focus #5), and expired/revoked 401 handling
 * - `routes/chat.ts` run-scoped grant attach & automatic revocation on run completion
 * - `backup.ts` export + restore round-trip of `artifact_blobs` BYTEA rows
 */
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import {
  parseModel3dManifest,
  type Model3dManifest,
  type RichArtifact,
} from '@overseeker/shared'
import { buildApp } from '../src/app.js'
import { exportBackup, restoreBackup, validateBackup } from '../src/backup.js'
import { CAD_MCP_PATH, CAD_MCP_SERVER_NAME, createCadMcpRegistry, type CadMcpRegistry } from '../src/cad-mcp.js'
import type { CadRunOutput, CadRunner } from '../src/cad-runner.js'
import { newId, nowIso, type Db } from '../src/db.js'
import { MOCK_PERMISSION_ID } from '../src/acp/mock.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { createRichArtifact, getArtifactBlob, storeArtifactBlob } from '../src/rich-artifacts.js'
import { createTestDb } from './helpers/db.js'

interface TestUser {
  id: string
  orgId: string
  cookie: string
}

function makeFakeGlb(tag = 1): Buffer {
  const buf = Buffer.alloc(32)
  buf.write('glTF', 0, 'ascii')
  buf.writeUInt32LE(2, 4)
  buf.writeUInt32LE(32, 8)
  // Include arbitrary non-UTF8 bytes to verify raw binary fidelity.
  buf[12] = tag & 0xff
  buf[13] = 0x00
  buf[14] = 0x80
  buf[15] = 0xff
  buf[16] = 0xfe
  buf[17] = 0xc0
  buf[18] = 0xaf
  return buf
}

function makeFakeStep(comment = 'SolidWorks export'): Buffer {
  // Include a non-UTF8 latin1 byte (0xE9 = é) in the STEP header comment (Review Focus #5).
  return Buffer.concat([
    Buffer.from('ISO-10303-21;\nHEADER;\n/* ', 'latin1'),
    Buffer.from(comment, 'latin1'),
    Buffer.from([0x20, 0xe9, 0x20]),
    Buffer.from('*/\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n', 'latin1'),
  ])
}

function makeFakeAsciiStl(): Buffer {
  return Buffer.from('solid part\nendsolid part\n', 'utf8')
}

function makeFake3mf(): Buffer {
  // Minimal valid ZIP local file header (`PK\x03\x04`) with 0-byte payload.
  const buf = Buffer.alloc(34, 0)
  buf[0] = 0x50
  buf[1] = 0x4b
  buf[2] = 0x03
  buf[3] = 0x04
  buf.writeUInt16LE(4, 26) // filename len
  buf.write('a.xml', 30, 4, 'ascii')
  return buf
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function registerUser(
  app: FastifyInstance,
  email: string,
  name: string,
  orgName?: string,
): Promise<TestUser> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, name, password: 'Password123!', ...(orgName ? { orgName } : {}) },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as { user: { id: string }; org: { id: string } }
  return { id: body.user.id, orgId: body.org.id, cookie: sessionCookie(res) }
}

async function addOrgMember(
  app: FastifyInstance,
  owner: TestUser,
  email: string,
  name: string,
): Promise<TestUser> {
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/members',
    headers: { cookie: owner.cookie },
    payload: { email, password: 'Password123!', name, role: 'member' },
  })
  expect(createRes.statusCode).toBe(200)
  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: 'Password123!' },
  })
  expect(loginRes.statusCode).toBe(200)
  const body = loginRes.json() as { user: { id: string }; org: { id: string } }
  return { id: body.user.id, orgId: body.org.id, cookie: sessionCookie(loginRes) }
}

describe('CAD MCP bridge, artifact blobs, parametric rebuilds, and import-3d', () => {
  let db: Db
  let app: FastifyInstance
  let cadMcp: CadMcpRegistry
  let clock: number
  let buildCalls: Array<{ script: string; parameters?: Record<string, number> }>
  let convertCalls: Array<{ filename: string; byteLength: number }>
  const servers: http.Server[] = []

  function createFakeCadRunner(): CadRunner {
    let seq = 1
    return {
      async runBuild123d(input): Promise<CadRunOutput> {
        buildCalls.push(input)
        const n = seq++
        const width = input.parameters?.width ?? 80
        return {
          glb: makeFakeGlb(n),
          step: makeFakeStep(`build-${n}-w${width}`),
          stl: makeFakeAsciiStl(),
          threemf: makeFake3mf(),
          boundsMm: { x: width, y: 50, z: 30 },
          parts: [{ id: 'body', name: 'Main Body', boundsMm: { x: width, y: 50, z: 30 } }],
          triangleCount: 512 + n,
        }
      },
      async convertModel(input): Promise<CadRunOutput> {
        convertCalls.push({ filename: input.filename, byteLength: input.data.byteLength })
        const n = seq++
        return {
          glb: makeFakeGlb(100 + n),
          boundsMm: { x: 120, y: 65, z: 22 },
          parts: [{ id: 'solid-1', name: 'Imported Bracket' }],
          triangleCount: 2048,
        }
      },
    }
  }

  async function startFakeOpenTerminal(
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  ): Promise<string> {
    const server = http.createServer(handler)
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as AddressInfo).port
    return `http://127.0.0.1:${port}`
  }

  beforeEach(async () => {
    resetRateLimits()
    clock = 10_000_000
    buildCalls = []
    convertCalls = []
    db = await createTestDb()
    cadMcp = createCadMcpRegistry({ now: () => clock })
    app = buildApp(db, {
      cadMcp,
      cadRunner: createFakeCadRunner(),
      enforceLegalAcceptance: false,
    })
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    while (servers.length > 0) {
      const srv = servers.pop()!
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  })

  it('GET /api/artifacts/:id/blobs/:blobId enforces org scoping and refuses cross-artifact and cross-org IDOR (404)', async () => {
    const alice = await registerUser(app, 'alice-blob@example.com', 'Alice', 'Org Alpha')
    const bob = await registerUser(app, 'bob-blob@example.com', 'Bob', 'Org Beta')

    const glb1 = makeFakeGlb(11)
    const step1 = makeFakeStep('alpha-1')
    const glb2 = makeFakeGlb(22)

    const blobG1 = await storeArtifactBlob(db, {
      orgId: alice.orgId,
      mimeType: 'model/gltf-binary',
      filename: 'a1.glb',
      data: glb1,
      createdBy: alice.id,
    })
    const blobS1 = await storeArtifactBlob(db, {
      orgId: alice.orgId,
      mimeType: 'application/step',
      filename: 'a1.step',
      data: step1,
      createdBy: alice.id,
    })
    const blobG2 = await storeArtifactBlob(db, {
      orgId: alice.orgId,
      mimeType: 'model/gltf-binary',
      filename: 'a2.glb',
      data: glb2,
      createdBy: alice.id,
    })

    const m1: Model3dManifest = {
      schema: 'overseeker.model3d.v1',
      title: 'Alpha Model 1',
      source: { engine: 'external' },
      geometry: { glbBlobId: blobG1.id, stepBlobId: blobS1.id },
    }
    const m2: Model3dManifest = {
      schema: 'overseeker.model3d.v1',
      title: 'Alpha Model 2',
      source: { engine: 'external' },
      geometry: { glbBlobId: blobG2.id },
    }
    const a1 = (await createRichArtifact(db, {
      orgId: alice.orgId,
      kind: 'model3d',
      title: m1.title,
      content: JSON.stringify(m1),
      origin: 'user',
      createdBy: alice.id,
    }))!
    await createRichArtifact(db, {
      orgId: alice.orgId,
      kind: 'model3d',
      title: m2.title,
      content: JSON.stringify(m2),
      origin: 'user',
      createdBy: alice.id,
    })

    // Valid owner request succeeds with nosniff + sandbox CSP + raw bytes.
    const okRes = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${a1.id}/blobs/${blobG1.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(okRes.statusCode).toBe(200)
    expect(okRes.headers['content-type']).toBe('model/gltf-binary')
    expect(okRes.headers['x-content-type-options']).toBe('nosniff')
    expect(okRes.headers['content-security-policy']).toContain('sandbox')
    expect(okRes.headers['cache-control']).toBe('no-store')
    expect(okRes.rawPayload.equals(glb1)).toBe(true)

    // Same-org cross-artifact IDOR (requesting a2's blob through a1) MUST 404.
    const crossArt = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${a1.id}/blobs/${blobG2.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(crossArt.statusCode).toBe(404)

    // Cross-org direct request MUST 404.
    const crossOrg = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${a1.id}/blobs/${blobG1.id}`,
      headers: { cookie: bob.cookie },
    })
    expect(crossOrg.statusCode).toBe(404)

    // Cross-org crafted manifest referencing Alice's valid blobId MUST still 404!
    const bobEvilManifest: Model3dManifest = {
      schema: 'overseeker.model3d.v1',
      title: 'Bob Crafted',
      source: { engine: 'external' },
      geometry: { glbBlobId: blobG1.id },
    }
    const bobArt = (await createRichArtifact(db, {
      orgId: bob.orgId,
      kind: 'model3d',
      title: bobEvilManifest.title,
      content: JSON.stringify(bobEvilManifest),
      origin: 'user',
      createdBy: bob.id,
    }))!
    const forgedBlob = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${bobArt.id}/blobs/${blobG1.id}`,
      headers: { cookie: bob.cookie },
    })
    expect(forgedBlob.statusCode).toBe(404)

    // Unauthenticated request MUST 401.
    const anon = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${a1.id}/blobs/${blobG1.id}`,
    })
    expect(anon.statusCode).toBe(401)
  })

  it('POST /api/artifacts/:id/rebuild updates parameter values via CadRunner and appends version 2', async () => {
    const alice = await registerUser(app, 'alice-rebuild@example.com', 'Alice')
    const v1Blob = await storeArtifactBlob(db, {
      orgId: alice.orgId,
      mimeType: 'model/gltf-binary',
      filename: 'box-v1.glb',
      data: makeFakeGlb(1),
      createdBy: alice.id,
    })
    const script = 'from build123d import *\nresult = Box(PARAMS["width"], PARAMS["height"], 20)'
    const v1Manifest: Model3dManifest = {
      schema: 'overseeker.model3d.v1',
      title: 'Parametric Box',
      source: {
        engine: 'build123d',
        script,
        parameters: [
          { name: 'width', label: 'Width', value: 80, min: 20, max: 200, step: 5, unit: 'mm' },
          { name: 'height', label: 'Height', value: 40, min: 10, max: 100, step: 5, unit: 'mm' },
        ],
      },
      geometry: { glbBlobId: v1Blob.id, boundsMm: { x: 80, y: 40, z: 20 } },
    }
    const art = (await createRichArtifact(db, {
      orgId: alice.orgId,
      kind: 'model3d',
      title: v1Manifest.title,
      content: JSON.stringify(v1Manifest),
      origin: 'user',
      createdBy: alice.id,
    }))!

    // Out-of-range parameter rejected with 400.
    const badRange = await app.inject({
      method: 'POST',
      url: `/api/artifacts/${art.id}/rebuild`,
      headers: { cookie: alice.cookie },
      payload: { parameters: { width: 500 } },
    })
    expect(badRange.statusCode).toBe(400)
    expect(buildCalls).toHaveLength(0)

    // Valid rebuild appends version 2 and keeps version 1 intact.
    const rebuildRes = await app.inject({
      method: 'POST',
      url: `/api/artifacts/${art.id}/rebuild`,
      headers: { cookie: alice.cookie },
      payload: { parameters: { width: 120 }, baseVersion: 1 },
    })
    expect(rebuildRes.statusCode).toBe(200)
    const updated = rebuildRes.json() as RichArtifact
    expect(updated.currentVersion).toBe(2)
    expect(updated.versions.map((v) => v.version)).toEqual([1, 2])
    expect(buildCalls).toEqual([{ script, parameters: { width: 120, height: 40 } }])

    const v2Manifest = parseModel3dManifest(updated.content)!
    expect(v2Manifest.source.parameters?.[0]?.value).toBe(120)
    expect(v2Manifest.source.parameters?.[1]?.value).toBe(40)
    expect(v2Manifest.geometry.glbBlobId).not.toBe(v1Blob.id)
    expect(v2Manifest.geometry.boundsMm?.x).toBe(120)

    // Current-version blob lookup serves v2; ?version=1 serves v1; v1 blob rejected without ?version=1.
    const v2Glb = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${art.id}/blobs/${v2Manifest.geometry.glbBlobId}`,
      headers: { cookie: alice.cookie },
    })
    expect(v2Glb.statusCode).toBe(200)
    const v1ViaCurrent = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${art.id}/blobs/${v1Blob.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(v1ViaCurrent.statusCode).toBe(404)
    const v1ViaPinned = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${art.id}/blobs/${v1Blob.id}?version=1`,
      headers: { cookie: alice.cookie },
    })
    expect(v1ViaPinned.statusCode).toBe(200)
    expect(v1ViaPinned.rawPayload.equals(makeFakeGlb(1))).toBe(true)
  })

  it('POST /api/artifacts/import-3d validates magic bytes, converts STEP, stores direct GLB, and exports formats cleanly', async () => {
    const alice = await registerUser(app, 'alice-import@example.com', 'Alice')

    // Spoofed magic bytes rejected with 400 before invoking runner.
    const spoofed = await app.inject({
      method: 'POST',
      url: '/api/artifacts/import-3d',
      headers: { cookie: alice.cookie },
      payload: {
        filename: 'fake.glb',
        dataBase64: Buffer.from('NOT_A_GLTF_HEADER_AT_ALL').toString('base64'),
      },
    })
    expect(spoofed.statusCode).toBe(400)
    expect(convertCalls).toHaveLength(0)

    // Direct valid GLB import succeeds without calling convertModel.
    const glbBytes = makeFakeGlb(77)
    const directRes = await app.inject({
      method: 'POST',
      url: '/api/artifacts/import-3d',
      headers: { cookie: alice.cookie },
      payload: {
        filename: 'Housing.glb',
        title: 'Direct Housing',
        dataBase64: glbBytes.toString('base64'),
      },
    })
    expect(directRes.statusCode).toBe(200)
    expect(convertCalls).toHaveLength(0)
    const directArt = directRes.json() as RichArtifact
    expect(directArt.kind).toBe('model3d')

    const glbExp = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${directArt.id}/export?format=glb`,
      headers: { cookie: alice.cookie },
    })
    expect(glbExp.statusCode).toBe(200)
    expect(glbExp.headers['content-type']).toBe('model/gltf-binary')
    expect(glbExp.rawPayload.equals(glbBytes)).toBe(true)

    const unsupportedExp = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${directArt.id}/export?format=pdf`,
      headers: { cookie: alice.cookie },
    })
    expect(unsupportedExp.statusCode).toBe(400)

    // STEP import converts via CadRunner and preserves the original STEP for export.
    const stepBytes = makeFakeStep('Autodesk Fusion Export')
    const stepRes = await app.inject({
      method: 'POST',
      url: '/api/artifacts/import-3d',
      headers: { cookie: alice.cookie },
      payload: {
        filename: 'C:\\Fusion\\Flange Mount.STEP',
        engine: 'autodesk',
        dataBase64: stepBytes.toString('base64'),
      },
    })
    expect(stepRes.statusCode).toBe(200)
    expect(convertCalls).toEqual([{ filename: 'Flange Mount.step', byteLength: stepBytes.byteLength }])
    const stepArt = stepRes.json() as RichArtifact
    const stepExp = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${stepArt.id}/export?format=step`,
      headers: { cookie: alice.cookie },
    })
    expect(stepExp.statusCode).toBe(200)
    expect(stepExp.headers['content-type']).toBe('application/step')
    expect(stepExp.rawPayload.equals(stepBytes)).toBe(true)
  })

  it('cad_run_build123d via /api/cad/mcp creates and updates a stored model3d artifact with glb/step/stl/3mf/py exports', async () => {
    const alice = await registerUser(app, 'alice-cad@example.com', 'Alice')
    const devRes = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
      payload: { name: 'workstation', kind: 'local' },
    })
    const device = devRes.json() as { id: string }
    const convRes = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: { deviceId: device.id, harness: 'mock', title: 'CAD Chat' },
    })
    const conv = convRes.json() as { id: string }

    const grant = cadMcp.issueGrant({
      orgId: alice.orgId,
      userId: alice.id,
      deviceId: device.id,
      conversationId: conv.id,
      runId: 'run-cad-1',
    })
    const authHeader = { authorization: `Bearer ${grant.token}` }

    // MCP initialize & tools/list
    const initRes = await app.inject({
      method: 'POST',
      url: CAD_MCP_PATH,
      headers: authHeader,
      payload: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    })
    expect(initRes.statusCode).toBe(200)
    expect(initRes.json().result.serverInfo.name).toBe(CAD_MCP_SERVER_NAME)

    const listRes = await app.inject({
      method: 'POST',
      url: CAD_MCP_PATH,
      headers: authHeader,
      payload: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    })
    expect(listRes.json().result.tools.map((t: { name: string }) => t.name)).toEqual([
      'cad_run_build123d',
      'cad_ingest_model',
    ])

    // Call cad_run_build123d to create v1
    const script = 'from build123d import *\nresult = Box(PARAMS["width"], 50, 30)'
    const callRes = await app.inject({
      method: 'POST',
      url: CAD_MCP_PATH,
      headers: authHeader,
      payload: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'cad_run_build123d',
          arguments: {
            title: 'Raspberry Pi Enclosure',
            script,
            parameters: [
              { name: 'width', label: 'Width', value: 90, min: 40, max: 200, step: 1, unit: 'mm' },
            ],
          },
        },
      },
    })
    expect(callRes.statusCode).toBe(200)
    const callResult = callRes.json().result
    expect(callResult.isError).toBeUndefined()
    const summary = JSON.parse(callResult.content[0].text) as {
      artifactId: string
      version: number
      exports: string[]
      boundsMm: { x: number; y: number; z: number }
    }
    expect(summary.version).toBe(1)
    expect(summary.boundsMm).toEqual({ x: 90, y: 50, z: 30 })
    expect(summary.exports).toEqual(['glb', 'step', 'stl', '3mf', 'py'])

    // Verify all 5 export formats work through GET /api/artifacts/:id/export
    for (const fmt of ['glb', 'step', 'stl', '3mf', 'py', 'source']) {
      const exp = await app.inject({
        method: 'GET',
        url: `/api/artifacts/${summary.artifactId}/export?format=${fmt}`,
        headers: { cookie: alice.cookie },
      })
      expect(exp.statusCode).toBe(200)
      if (fmt === 'py') expect(exp.body).toBe(script)
    }

    // Call cad_run_build123d with artifactId to append v2
    const updateRes = await app.inject({
      method: 'POST',
      url: CAD_MCP_PATH,
      headers: authHeader,
      payload: {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'cad_run_build123d',
          arguments: {
            title: 'Raspberry Pi Enclosure',
            script,
            artifactId: summary.artifactId,
            parameters: [
              { name: 'width', label: 'Width', value: 110, min: 40, max: 200, step: 1, unit: 'mm' },
            ],
          },
        },
      },
    })
    const v2Summary = JSON.parse(updateRes.json().result.content[0].text) as { version: number }
    expect(v2Summary.version).toBe(2)
  })

  it('cad_ingest_model reads a SolidWorks/Autodesk .step from paired open-terminal device, converts to GLB, and creates model3d artifact', async () => {
    const stepBytes = makeFakeStep('SolidWorks 2025 Bracket')
    let requestedPath = ''
    const baseUrl = await startFakeOpenTerminal((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      requestedPath = url.searchParams.get('path') ?? ''
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(stepBytes)
    })

    const alice = await registerUser(app, 'alice-sw@example.com', 'Alice')
    const devRes = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
      payload: {
        name: 'CAD Windows PC',
        kind: 'open-terminal',
        baseUrl,
        token: '',
      },
    })
    expect(devRes.statusCode).toBe(200)
    const device = devRes.json() as { id: string }

    const convRes = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: { deviceId: device.id, harness: 'mock', title: 'SolidWorks Review' },
    })
    const conv = convRes.json() as { id: string }

    const grant = cadMcp.issueGrant({
      orgId: alice.orgId,
      userId: alice.id,
      deviceId: device.id,
      conversationId: conv.id,
      runId: 'run-sw-1',
    })

    const winStepPath = 'C:\\SolidWorks Projects\\Gear Box\\Bracket Rev 2.STEP'
    const res = await app.inject({
      method: 'POST',
      url: CAD_MCP_PATH,
      headers: { authorization: `Bearer ${grant.token}` },
      payload: {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'cad_ingest_model',
          arguments: {
            devicePath: winStepPath,
            title: 'Gear Box Bracket Rev 2',
            engine: 'solidworks',
          },
        },
      },
    })
    expect(res.statusCode).toBe(200)
    const toolResult = res.json().result
    expect(toolResult.isError).toBeUndefined()
    expect(requestedPath).toBe(winStepPath)
    expect(convertCalls).toEqual([
      { filename: 'Bracket Rev 2.step', byteLength: stepBytes.byteLength },
    ])

    const parsed = JSON.parse(toolResult.content[0].text) as {
      artifactId: string
      version: number
      engine: string
      exports: string[]
    }
    expect(parsed.version).toBe(1)
    expect(parsed.engine).toBe('solidworks')
    expect(parsed.exports).toEqual(['glb', 'step'])

    // Verify stored artifact manifest & blob download
    const artRes = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${parsed.artifactId}`,
      headers: { cookie: alice.cookie },
    })
    expect(artRes.statusCode).toBe(200)
    const art = artRes.json() as RichArtifact
    const manifest = parseModel3dManifest(art.content)!
    expect(manifest.source).toEqual({ engine: 'solidworks', sourcePath: winStepPath })

    const blobRes = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${parsed.artifactId}/blobs/${manifest.geometry.glbBlobId}`,
      headers: { cookie: alice.cookie },
    })
    expect(blobRes.statusCode).toBe(200)
    expect(blobRes.rawPayload.subarray(0, 4).toString('ascii')).toBe('glTF')

    const stepExp = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${parsed.artifactId}/export?format=step`,
      headers: { cookie: alice.cookie },
    })
    expect(stepExp.statusCode).toBe(200)
    expect(stepExp.rawPayload.equals(stepBytes)).toBe(true)
  })

  it('expired, revoked, or missing run grant returns 401 on /api/cad/mcp', async () => {
    const alice = await registerUser(app, 'alice-401@example.com', 'Alice')
    const grant = cadMcp.issueGrant({
      orgId: alice.orgId,
      userId: alice.id,
      conversationId: newId(),
      runId: 'run-exp',
      ttlMs: 1_000,
    })

    // Missing header -> 401
    const noAuth = await app.inject({
      method: 'POST',
      url: CAD_MCP_PATH,
      payload: { jsonrpc: '2.0', id: 1, method: 'ping' },
    })
    expect(noAuth.statusCode).toBe(401)

    // DELETE revokes grant and subsequent POST returns 401
    const delRes = await app.inject({
      method: 'DELETE',
      url: CAD_MCP_PATH,
      headers: { authorization: `Bearer ${grant.token}` },
    })
    expect(delRes.statusCode).toBe(204)
    const afterDel = await app.inject({
      method: 'POST',
      url: CAD_MCP_PATH,
      headers: { authorization: `Bearer ${grant.token}` },
      payload: { jsonrpc: '2.0', id: 2, method: 'ping' },
    })
    expect(afterDel.statusCode).toBe(401)

    // Expired grant returns 401
    const expGrant = cadMcp.issueGrant({
      orgId: alice.orgId,
      userId: alice.id,
      conversationId: newId(),
      runId: 'run-exp-2',
      ttlMs: 500,
    })
    clock += 600
    const afterExp = await app.inject({
      method: 'POST',
      url: CAD_MCP_PATH,
      headers: { authorization: `Bearer ${expGrant.token}` },
      payload: { jsonrpc: '2.0', id: 3, method: 'ping' },
    })
    expect(afterExp.statusCode).toBe(401)
  })

  it('backup export and restore preserve artifact_blobs BYTEA rows byte-for-byte', async () => {
    const alice = await registerUser(app, 'alice-backup@example.com', 'Alice')
    const binaryPayload = makeFakeGlb(99)
    const blob = await storeArtifactBlob(db, {
      orgId: alice.orgId,
      mimeType: 'model/gltf-binary',
      filename: 'backup-model.glb',
      data: binaryPayload,
      createdBy: alice.id,
    })
    const manifest: Model3dManifest = {
      schema: 'overseeker.model3d.v1',
      title: 'Backup Model',
      source: { engine: 'external' },
      geometry: { glbBlobId: blob.id },
    }
    await createRichArtifact(db, {
      orgId: alice.orgId,
      kind: 'model3d',
      title: manifest.title,
      content: JSON.stringify(manifest),
      origin: 'user',
      createdBy: alice.id,
    })

    const archive = await exportBackup(db)
    const targetDb = await createTestDb()
    try {
      const validated = await validateBackup(targetDb, JSON.parse(JSON.stringify(archive)))
      await restoreBackup(targetDb, validated)
      const restored = await getArtifactBlob(targetDb, alice.orgId, blob.id)
      expect(restored).toBeDefined()
      expect(restored!.data.equals(binaryPayload)).toBe(true)
      expect(restored!.sha256).toBe(blob.sha256)
    } finally {
      await targetDb.close()
    }
  })

  it('routes/chat.ts attaches overseeker-cad grant during a run and revokes it when the run finishes', async () => {
    const alice = await registerUser(app, 'alice-chat-cad@example.com', 'Alice')
    const devRes = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
      payload: { name: 'cad-local', kind: 'local' },
    })
    const device = devRes.json() as { id: string }
    const convRes = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: { deviceId: device.id, harness: 'mock', title: 'Chat CAD Hook' },
    })
    const conv = convRes.json() as { id: string }

    let issuedCount = 0
    const origIssue = cadMcp.issueGrant.bind(cadMcp)
    cadMcp.issueGrant = (input) => {
      issuedCount += 1
      return origIssue(input)
    }

    const promptRes = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/prompt`,
      headers: { cookie: alice.cookie },
      payload: { text: 'Design a 3D bracket' },
    })
    expect(promptRes.statusCode).toBe(202)
    expect(issuedCount).toBe(1)
    // Grant is live while the run is active (mock harness awaits permission approval).
    expect(cadMcp.activeCount()).toBe(1)

    // Approve mock permission so the run completes normally.
    const permRes = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/permissions/${MOCK_PERMISSION_ID}`,
      headers: { cookie: alice.cookie },
      payload: { optionId: 'allow' },
    })
    expect(permRes.statusCode).toBe(200)

    const deadline = Date.now() + 5_000
    while (cadMcp.activeCount() > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
    expect(cadMcp.activeCount()).toBe(0)

    // Starting another run and cancelling it immediately revokes the grant too.
    const prompt2 = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/prompt`,
      headers: { cookie: alice.cookie },
      payload: { text: 'Cancel this CAD run' },
    })
    expect(prompt2.statusCode).toBe(202)
    expect(issuedCount).toBe(2)
    expect(cadMcp.activeCount()).toBe(1)

    const cancelRes = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/cancel`,
      headers: { cookie: alice.cookie },
    })
    expect(cancelRes.statusCode).toBe(200)
    expect(cadMcp.activeCount()).toBe(0)

    // Ensure no orphaned rows when testing timestamp helper
    expect(typeof nowIso()).toBe('string')
  })

  it('prevents same-org blob IDOR forgery via POST /api/artifacts and POST /api/artifacts/:id/versions', async () => {
    const alice = await registerUser(app, 'alice-sameorg@example.com', 'Alice', 'Shared Org')
    const bob = await addOrgMember(app, alice, 'bob-sameorg@example.com', 'Bob')

    const aliceGlb = await storeArtifactBlob(db, {
      orgId: alice.orgId,
      mimeType: 'model/gltf-binary',
      filename: 'alice-secret.glb',
      data: makeFakeGlb(41),
      createdBy: alice.id,
    })
    const bobGlb = await storeArtifactBlob(db, {
      orgId: bob.orgId,
      mimeType: 'model/gltf-binary',
      filename: 'bob-own.glb',
      data: makeFakeGlb(42),
      createdBy: bob.id,
    })

    // Bob tries to forge a new model3d artifact referencing Alice's same-org blob -> MUST reject (400).
    const forgedCreate = await app.inject({
      method: 'POST',
      url: '/api/artifacts',
      headers: { cookie: bob.cookie },
      payload: {
        kind: 'model3d',
        title: 'Stolen Part',
        content: JSON.stringify({
          schema: 'overseeker.model3d.v1',
          title: 'Stolen Part',
          source: { engine: 'external' },
          geometry: { glbBlobId: aliceGlb.id },
        }),
      },
    })
    expect(forgedCreate.statusCode).toBe(400)

    // Bob CAN create a model3d artifact referencing his own blob.
    const bobCreate = await app.inject({
      method: 'POST',
      url: '/api/artifacts',
      headers: { cookie: bob.cookie },
      payload: {
        kind: 'model3d',
        title: 'Bob Own Part',
        content: JSON.stringify({
          schema: 'overseeker.model3d.v1',
          title: 'Bob Own Part',
          source: { engine: 'external' },
          geometry: { glbBlobId: bobGlb.id },
        }),
      },
    })
    expect(bobCreate.statusCode).toBe(200)
    const bobArtifact = bobCreate.json() as RichArtifact

    // Bob tries to inject Alice's blob into a new version of Bob's artifact -> MUST reject (400).
    const forgedVersion = await app.inject({
      method: 'POST',
      url: `/api/artifacts/${bobArtifact.id}/versions`,
      headers: { cookie: bob.cookie },
      payload: {
        content: JSON.stringify({
          schema: 'overseeker.model3d.v1',
          title: 'Bob Own Part',
          source: { engine: 'external' },
          geometry: { glbBlobId: bobGlb.id, stepBlobId: aliceGlb.id },
        }),
      },
    })
    expect(forgedVersion.statusCode).toBe(400)

    // Alice creates an org_editable=1 artifact; Bob (co-editor) CAN save a version keeping Alice's
    // existing blob, but STILL cannot attach an unrelated blob Alice created elsewhere!
    const aliceOtherGlb = await storeArtifactBlob(db, {
      orgId: alice.orgId,
      mimeType: 'model/gltf-binary',
      filename: 'alice-private-2.glb',
      data: makeFakeGlb(43),
      createdBy: alice.id,
    })
    const aliceArt = (await createRichArtifact(db, {
      orgId: alice.orgId,
      kind: 'model3d',
      title: 'Shared CAD',
      content: JSON.stringify({
        schema: 'overseeker.model3d.v1',
        title: 'Shared CAD',
        source: { engine: 'external' },
        geometry: { glbBlobId: aliceGlb.id },
      }),
      origin: 'user',
      createdBy: alice.id,
    }))!
    const enableCollab = await app.inject({
      method: 'PATCH',
      url: `/api/artifacts/${aliceArt.id}`,
      headers: { cookie: alice.cookie },
      payload: { orgEditable: true },
    })
    expect(enableCollab.statusCode).toBe(200)

    const validCoEdit = await app.inject({
      method: 'POST',
      url: `/api/artifacts/${aliceArt.id}/versions`,
      headers: { cookie: bob.cookie },
      payload: {
        content: JSON.stringify({
          schema: 'overseeker.model3d.v1',
          title: 'Shared CAD Updated',
          source: { engine: 'external' },
          geometry: { glbBlobId: aliceGlb.id },
        }),
      },
    })
    expect(validCoEdit.statusCode).toBe(200)

    const evilCoEdit = await app.inject({
      method: 'POST',
      url: `/api/artifacts/${aliceArt.id}/versions`,
      headers: { cookie: bob.cookie },
      payload: {
        content: JSON.stringify({
          schema: 'overseeker.model3d.v1',
          title: 'Shared CAD Smuggled',
          source: { engine: 'external' },
          geometry: { glbBlobId: aliceGlb.id, stepBlobId: aliceOtherGlb.id },
        }),
      },
    })
    expect(evilCoEdit.statusCode).toBe(400)
  })

  it('refuses non-creator writes when org_editable = 0 on rebuild, cad_run_build123d, and cad_ingest_model', async () => {
    const alice = await registerUser(app, 'alice-ro@example.com', 'Alice', 'RBAC Org')
    const bob = await addOrgMember(app, alice, 'bob-ro@example.com', 'Bob')

    const aliceDev = (
      await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: alice.cookie },
        payload: { name: 'alice-dev', kind: 'local' },
      })
    ).json() as { id: string }
    const aliceConv = (
      await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: { cookie: alice.cookie },
        payload: { deviceId: aliceDev.id, harness: 'mock', title: 'Shared Readonly Chat' },
      })
    ).json() as { id: string }

    // Share Alice's conversation read-only with Bob while org_editable stays 0.
    const shareRes = await app.inject({
      method: 'POST',
      url: `/api/conversations/${aliceConv.id}/share`,
      headers: { cookie: alice.cookie },
      payload: { userId: bob.id },
    })
    expect(shareRes.statusCode).toBe(200)

    const aliceBlob = await storeArtifactBlob(db, {
      orgId: alice.orgId,
      mimeType: 'model/gltf-binary',
      filename: 'alice-ro.glb',
      data: makeFakeGlb(55),
      createdBy: alice.id,
    })
    const aliceArt = (await createRichArtifact(db, {
      orgId: alice.orgId,
      kind: 'model3d',
      title: 'Alice Parametric Part',
      content: JSON.stringify({
        schema: 'overseeker.model3d.v1',
        title: 'Alice Parametric Part',
        source: {
          engine: 'build123d',
          script: 'result = Box(PARAMS["width"], 20, 10)',
          parameters: [{ name: 'width', label: 'Width', value: 50, min: 10, max: 100, step: 1 }],
        },
        geometry: { glbBlobId: aliceBlob.id },
      }),
      origin: 'run',
      createdBy: alice.id,
      conversationId: aliceConv.id,
    }))!

    // Bob can read Alice's artifact via shared conversation, but POST /rebuild MUST fail with 403.
    const bobRead = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${aliceArt.id}`,
      headers: { cookie: bob.cookie },
    })
    expect(bobRead.statusCode).toBe(200)

    const bobRebuild = await app.inject({
      method: 'POST',
      url: `/api/artifacts/${aliceArt.id}/rebuild`,
      headers: { cookie: bob.cookie },
      payload: { parameters: { width: 60 } },
    })
    expect(bobRebuild.statusCode).toBe(403)
    expect(buildCalls).toHaveLength(0)

    // Bob's own CAD MCP grant attempting to overwrite Alice's read-only artifact MUST fail cleanly.
    const otUrl = await startFakeOpenTerminal((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(makeFakeStep('bob-attempt'))
    })
    const bobDev = (
      await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: bob.cookie },
        payload: { name: 'bob-ot', kind: 'open-terminal', baseUrl: otUrl, token: '' },
      })
    ).json() as { id: string }
    const bobConv = (
      await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: { cookie: bob.cookie },
        payload: { deviceId: bobDev.id, harness: 'mock', title: 'Bob Chat' },
      })
    ).json() as { id: string }
    const bobGrant = cadMcp.issueGrant({
      orgId: bob.orgId,
      userId: bob.id,
      deviceId: bobDev.id,
      conversationId: bobConv.id,
      runId: 'run-bob-ro',
    })

    const mcpBuildAttempt = await app.inject({
      method: 'POST',
      url: CAD_MCP_PATH,
      headers: { authorization: `Bearer ${bobGrant.token}` },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'cad_run_build123d',
          arguments: {
            title: 'Overwrite Attempt',
            script: 'result = Box(10, 10, 10)',
            artifactId: aliceArt.id,
          },
        },
      },
    })
    expect(mcpBuildAttempt.statusCode).toBe(200)
    expect(mcpBuildAttempt.json().result.isError).toBe(true)
    expect(buildCalls).toHaveLength(0)

    const mcpIngestAttempt = await app.inject({
      method: 'POST',
      url: CAD_MCP_PATH,
      headers: { authorization: `Bearer ${bobGrant.token}` },
      payload: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'cad_ingest_model',
          arguments: {
            devicePath: '/tmp/part.step',
            artifactId: aliceArt.id,
          },
        },
      },
    })
    expect(mcpIngestAttempt.statusCode).toBe(200)
    expect(mcpIngestAttempt.json().result.isError).toBe(true)
    expect(convertCalls).toHaveLength(0)
  })

  it('revokes live CAD MCP grants on conversation plan mode/archive/delete, device disconnect/delete, and member offboarding', async () => {
    const alice = await registerUser(app, 'alice-lifecycle@example.com', 'Alice', 'Lifecycle Org')
    const bob = await addOrgMember(app, alice, 'bob-lifecycle@example.com', 'Bob')

    const devA = (
      await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: alice.cookie },
        payload: { name: 'dev-a', kind: 'local' },
      })
    ).json() as { id: string }
    const convA = (
      await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: { cookie: alice.cookie },
        payload: { deviceId: devA.id, harness: 'mock', title: 'Conv A' },
      })
    ).json() as { id: string }

    // Enabling plan mode revokes conversation CAD grants.
    const gPlan = cadMcp.issueGrant({
      orgId: alice.orgId,
      userId: alice.id,
      deviceId: devA.id,
      conversationId: convA.id,
      runId: 'r-plan',
    })
    expect(cadMcp.resolveGrant(gPlan.token)).not.toBeNull()
    await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${convA.id}`,
      headers: { cookie: alice.cookie },
      payload: { planMode: true },
    })
    expect(cadMcp.resolveGrant(gPlan.token)).toBeNull()

    // Archiving a conversation revokes conversation CAD grants.
    const gArch = cadMcp.issueGrant({
      orgId: alice.orgId,
      userId: alice.id,
      deviceId: devA.id,
      conversationId: convA.id,
      runId: 'r-arch',
    })
    await app.inject({
      method: 'POST',
      url: `/api/conversations/${convA.id}/archive`,
      headers: { cookie: alice.cookie },
    })
    expect(cadMcp.resolveGrant(gArch.token)).toBeNull()

    // Deleting a conversation revokes conversation CAD grants.
    const gDelConv = cadMcp.issueGrant({
      orgId: alice.orgId,
      userId: alice.id,
      deviceId: devA.id,
      conversationId: convA.id,
      runId: 'r-delc',
    })
    await app.inject({
      method: 'DELETE',
      url: `/api/conversations/${convA.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(cadMcp.resolveGrant(gDelConv.token)).toBeNull()

    // Disconnecting and deleting a device revokes device CAD grants.
    const gDisc = cadMcp.issueGrant({
      orgId: alice.orgId,
      userId: alice.id,
      deviceId: devA.id,
      conversationId: newId(),
      runId: 'r-disc',
    })
    await app.inject({
      method: 'POST',
      url: `/api/devices/${devA.id}/disconnect`,
      headers: { cookie: alice.cookie },
    })
    expect(cadMcp.resolveGrant(gDisc.token)).toBeNull()

    const gDelDev = cadMcp.issueGrant({
      orgId: alice.orgId,
      userId: alice.id,
      deviceId: devA.id,
      conversationId: newId(),
      runId: 'r-deld',
    })
    await app.inject({
      method: 'DELETE',
      url: `/api/devices/${devA.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(cadMcp.resolveGrant(gDelDev.token)).toBeNull()

    // Removing a member revokes all of their org CAD grants.
    const gBob = cadMcp.issueGrant({
      orgId: bob.orgId,
      userId: bob.id,
      conversationId: newId(),
      runId: 'r-bob',
    })
    const delMem = await app.inject({
      method: 'DELETE',
      url: `/api/members/${bob.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(delMem.statusCode).toBe(200)
    expect(cadMcp.resolveGrant(gBob.token)).toBeNull()
  })
})
