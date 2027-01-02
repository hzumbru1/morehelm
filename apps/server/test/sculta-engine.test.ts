import { describe, expect, it } from 'vitest'
import { MODEL3D_SOURCE_ENGINES, parseModel3dManifest } from '@morehelm/shared'
import { CAD_MCP_TOOLS } from '../src/cad-mcp.js'
import { hasCadPromptIntent } from '../src/routes/chat-prompt.js'

describe('Sculta optional 3D engine (#151)', () => {
  it('accepts sculta in shared Model3dSourceEngine, manifest parser, MCP schema, and CAD prompt intent', () => {
    expect(MODEL3D_SOURCE_ENGINES).toContain('build123d')
    expect(MODEL3D_SOURCE_ENGINES).toContain('sculta')

    const parsed = parseModel3dManifest(
      JSON.stringify({
        schema: 'morehelm.model3d.v1',
        title: 'Organic Vase',
        units: 'mm',
        source: { engine: 'sculta', script: '' },
        parameters: [],
        geometry: { glbBlobId: 'blob_123', stlBlobId: 'blob_456' },
        parts: [],
        boundsMm: { min: [-25, -25, 0], max: [25, 25, 80], size: [50, 50, 80] },
        stats: { triangleCount: 12000, partCount: 1, fileBytes: 240000 },
      }),
    )
    expect(parsed).not.toBeNull()
    expect(parsed?.source.engine).toBe('sculta')

    const ingestTool = CAD_MCP_TOOLS.find((t) => t.name === 'cad_ingest_model')
    expect(ingestTool).toBeDefined()
    const props = ingestTool!.inputSchema.properties as Record<string, { enum?: string[] }>
    expect(props.engine?.enum).toContain('sculta')

    expect(hasCadPromptIntent('Use sculta to sculpt an organic figurine')).toBe(true)
    expect(hasCadPromptIntent('Design a sculptural ceramic vase')).toBe(true)
  })
})

describe('CAD tools are not attached to ordinary writing', () => {
  it('ignores "sculpt" used as a figure of speech', () => {
    expect(hasCadPromptIntent('Help me sculpt a better opening paragraph')).toBe(false)
    expect(hasCadPromptIntent('We are sculpting the roadmap for next year')).toBe(false)
  })
})
