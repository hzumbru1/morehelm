import { useState } from 'react'
import type { McpImportPreviewResult } from '@overseeker/shared'
import { errorMessage, previewMcpImport } from '../api.js'
import { Banner, SectionCard, Tag } from '../ui/index.js'

export function McpImportPanel() {
  const [format, setFormat] = useState<'mcpServers' | 'mcpb'>('mcpServers')
  const [content, setContent] = useState('')
  const [preview, setPreview] = useState<McpImportPreviewResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function handlePreview() {
    if (!content.trim()) return
    setBusy(true)
    setError('')
    setPreview(null)
    try {
      const res = await previewMcpImport({ format, content })
      setPreview(res)
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <SectionCard
      title="Import MCP config or .mcpb bundle manifest"
      description="Validates pasted mcpServers JSON (per-entry — one bad entry never sinks the rest) or an .mcpb manifest.json. Secret values are redacted and nothing is saved or executed automatically."
    >
      {error ? <Banner tone="danger">{error}</Banner> : null}

      <div className="settings-inline-row">
        <select
          className="scim-role-select"
          aria-label="MCP import format"
          value={format}
          onChange={(e) => {
            setFormat(e.target.value as 'mcpServers' | 'mcpb')
            setPreview(null)
          }}
        >
          <option value="mcpServers">mcpServers JSON</option>
          <option value="mcpb">.mcpb manifest.json</option>
        </select>
        <button
          type="button"
          className="secondary"
          disabled={busy || !content.trim()}
          onClick={() => void handlePreview()}
        >
          {busy ? 'Validating…' : 'Preview import'}
        </button>
      </div>

      <textarea
        rows={5}
        aria-label="MCP import JSON content"
        placeholder={
          format === 'mcpb'
            ? '{ "manifest_version": "0.1", "name": "my-bundle", "version": "1.0.0", "server": { "type": "node", "entry_point": "dist/index.js" } }'
            : '{ "mcpServers": { "example": { "url": "https://example.com/mcp" } } }'
        }
        value={content}
        onChange={(e) => setContent(e.target.value)}
        spellCheck={false}
      />

      {preview ? (
        <div className="settings-stack-sm">
          {preview.manifest ? (
            <div className="small">
              <strong>Bundle:</strong> {preview.manifest.displayName || preview.manifest.name}{' '}
              <code>v{preview.manifest.version}</code> ({preview.manifest.serverType}:{' '}
              <code>{preview.manifest.entryPoint}</code>)
            </div>
          ) : null}

          {preview.entries.length > 0 ? (
            <div className="settings-stack-sm">
              <strong className="small">Valid entries ({preview.entries.length})</strong>
              {preview.entries.map((entry) => (
                <div key={entry.name} className="mcp-preview-entry small">
                  <div className="settings-item-title-row">
                    <strong>{entry.name}</strong>
                    <Tag tone="neutral">{entry.type}</Tag>
                    {entry.url ? (
                      <code className="settings-break-all">{entry.url}</code>
                    ) : entry.command ? (
                      <code className="settings-break-all">{entry.command}</code>
                    ) : null}
                  </div>
                  {entry.warnings.map((w, idx) => (
                    <div key={`${entry.name}-w-${idx}`} className="muted small">
                      Warning ({w.code}): {w.message}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          ) : null}

          {preview.errors.length > 0 ? (
            <Banner tone="danger">
              <div className="settings-stack-sm">
                <strong>Rejected entries ({preview.errors.length}):</strong>
                {preview.errors.map((err, idx) => (
                  <div key={`${err.name}-e-${idx}`}>
                    <code>{err.name}</code>: {err.message}
                  </div>
                ))}
              </div>
            </Banner>
          ) : null}
        </div>
      ) : null}
    </SectionCard>
  )
}
