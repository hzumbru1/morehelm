import { useRef, useState } from 'react'
import type { ChangeEvent } from 'react'
import type { McpImportError, ParsedMcpImportEntry } from '@overseeker/shared'
import { errorMessage, previewMcpImport, saveMcpServer } from '../api.js'
import { Banner, ButtonGroup, SectionCard, Tag } from '../ui/index.js'

interface StagedImportEntry {
  key: string
  slug: string
  sourceLabel: string
  entry: ParsedMcpImportEntry
  selected: boolean
}

function normalizeMcpSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}

function bufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

export interface McpImportPanelProps {
  /** Called after one or more MCP servers are saved so the parent reloads the org allowlist. */
  onImported?: () => void
}

export function McpImportPanel({ onImported }: McpImportPanelProps) {
  const [format, setFormat] = useState<'mcpServers' | 'mcpb'>('mcpServers')
  const [content, setContent] = useState('')
  const [staged, setStaged] = useState<StagedImportEntry[]>([])
  const [errors, setErrors] = useState<McpImportError[]>([])
  const [busy, setBusy] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  function appendResult(
    sourceLabel: string,
    res: {
      entries: ParsedMcpImportEntry[]
      errors: McpImportError[]
      manifest?: { entryPoint: string }
    },
    replace: boolean,
  ) {
    const nextEntries: StagedImportEntry[] = []
    const nextErrors: McpImportError[] = [...res.errors]

    for (const entry of res.entries) {
      const slug = normalizeMcpSlug(entry.name)
      if (!slug || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
        nextErrors.push({
          name: entry.name,
          message: `${sourceLabel}: could not derive a valid lowercase org MCP slug`,
        })
        continue
      }
      const patchedEntry: ParsedMcpImportEntry =
        entry.type === 'local' &&
        (!entry.args || entry.args.length === 0) &&
        res.manifest?.entryPoint
          ? { ...entry, args: [res.manifest.entryPoint] }
          : entry
      nextEntries.push({
        key: `${sourceLabel}:${slug}:${entry.type}:${entry.url ?? entry.command ?? ''}`,
        slug,
        sourceLabel,
        entry: patchedEntry,
        selected: true,
      })
    }

    setStaged((prev) => {
      if (replace) return nextEntries
      const bySlug = new Map(prev.map((item) => [item.slug, item]))
      for (const item of nextEntries) bySlug.set(item.slug, item)
      return Array.from(bySlug.values())
    })
    setErrors((prev) => (replace ? nextErrors : [...prev, ...nextErrors]))
  }

  async function handlePreview() {
    if (!content.trim() || busy || saving) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const res = await previewMcpImport({ format, content })
      appendResult(format === 'mcpb' ? 'Pasted .mcpb manifest' : 'Pasted mcpServers JSON', res, true)
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleFilesChange(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''
    if (files.length === 0 || busy || saving) return
    setBusy(true)
    setError('')
    setNotice('')
    const newErrors: McpImportError[] = []
    for (const file of files) {
      try {
        const lower = file.name.toLowerCase()
        if (lower.endsWith('.mcpb') || lower.endsWith('.zip')) {
          const buf = await file.arrayBuffer()
          const res = await previewMcpImport({
            format: 'mcpb-archive',
            archiveBase64: bufferToBase64(buf),
          })
          appendResult(file.name, res, false)
        } else {
          const text = await file.text()
          const inferredFormat: 'mcpServers' | 'mcpb' =
            lower.includes('manifest') || text.includes('"manifest_version"')
              ? 'mcpb'
              : 'mcpServers'
          const res = await previewMcpImport({ format: inferredFormat, content: text })
          appendResult(file.name, res, false)
        }
      } catch (err: unknown) {
        newErrors.push({ name: file.name, message: errorMessage(err) })
      }
    }
    if (newErrors.length > 0) {
      setErrors((prev) => [...prev, ...newErrors])
    }
    setBusy(false)
  }

  async function handleSaveSelected() {
    const chosen = staged.filter((item) => item.selected)
    if (chosen.length === 0 || saving) return
    setSaving(true)
    setError('')
    setNotice('')
    const savedSlugs: string[] = []
    const saveErrors: McpImportError[] = []

    for (const item of chosen) {
      try {
        if (item.entry.type === 'remote') {
          if (!item.entry.url) {
            saveErrors.push({ name: item.slug, message: 'remote MCP entry is missing url' })
            continue
          }
          await saveMcpServer(item.slug, {
            type: 'remote',
            url: item.entry.url,
            enabled: true,
          })
        } else {
          const cmd = [item.entry.command ?? '', ...(item.entry.args ?? [])].filter(Boolean)
          if (cmd.length === 0) {
            saveErrors.push({ name: item.slug, message: 'local MCP entry is missing command' })
            continue
          }
          await saveMcpServer(item.slug, {
            type: 'local',
            command: cmd,
            enabled: true,
          })
        }
        savedSlugs.push(item.slug)
      } catch (err: unknown) {
        saveErrors.push({ name: item.slug, message: errorMessage(err) })
      }
    }

    if (savedSlugs.length > 0) {
      const savedSet = new Set(savedSlugs)
      setStaged((prev) => prev.filter((item) => !savedSet.has(item.slug)))
      setNotice(
        `Added ${savedSlugs.length} MCP server${savedSlugs.length === 1 ? '' : 's'} to the org allowlist (${savedSlugs.join(', ')}). Configure any required credentials per user under Account → MCP credentials.`,
      )
      onImported?.()
    }
    if (saveErrors.length > 0) {
      setErrors(saveErrors)
    }
    setSaving(false)
  }

  const selectedCount = staged.filter((item) => item.selected).length

  return (
    <SectionCard
      title="Import MCP configs or .mcpb bundles (admins only)"
      description="Upload one or more .mcpb bundle archives / JSON files, or paste mcpServers JSON or manifest.json. Review warnings, then save approved servers into the workspace org allowlist. Secret values are never imported automatically."
    >
      {error ? <Banner tone="danger">{error}</Banner> : null}
      {notice ? <Banner tone="ok">{notice}</Banner> : null}

      <div className="settings-inline-row">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept=".mcpb,.json,.zip"
          aria-label="Upload .mcpb archives or MCP JSON files"
          hidden
          onChange={(e) => void handleFilesChange(e)}
        />
        <button
          type="button"
          className="secondary"
          disabled={busy || saving}
          onClick={() => fileInputRef.current?.click()}
        >
          {busy ? 'Inspecting…' : 'Upload .mcpb / .json files'}
        </button>
        <select
          className="scim-role-select"
          aria-label="MCP import format"
          value={format}
          onChange={(e) => setFormat(e.target.value as 'mcpServers' | 'mcpb')}
        >
          <option value="mcpServers">mcpServers JSON</option>
          <option value="mcpb">.mcpb manifest.json</option>
        </select>
        <button
          type="button"
          className="secondary"
          disabled={busy || saving || !content.trim()}
          onClick={() => void handlePreview()}
        >
          {busy ? 'Validating…' : 'Preview pasted JSON'}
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

      {staged.length > 0 ? (
        <div className="settings-stack-sm">
          <div className="settings-inline-row">
            <strong className="small">
              Ready to approve ({selectedCount} of {staged.length} selected)
            </strong>
            <ButtonGroup>
              <button
                type="button"
                className="primary"
                disabled={saving || busy || selectedCount === 0}
                onClick={() => void handleSaveSelected()}
              >
                {saving
                  ? 'Saving…'
                  : `Import & save ${selectedCount} to org allowlist`}
              </button>
              <button
                type="button"
                className="ghost small"
                disabled={saving || busy}
                onClick={() => {
                  setStaged([])
                  setErrors([])
                }}
              >
                Clear list
              </button>
            </ButtonGroup>
          </div>
          {staged.map((item) => (
            <div key={item.key} className="mcp-preview-entry small">
              <div className="settings-item-title-row">
                <label className="settings-inline-row">
                  <input
                    type="checkbox"
                    checked={item.selected}
                    disabled={saving}
                    onChange={(e) => {
                      const checked = e.target.checked
                      setStaged((prev) =>
                        prev.map((row) =>
                          row.key === item.key ? { ...row, selected: checked } : row,
                        ),
                      )
                    }}
                  />
                  <strong>{item.slug}</strong>
                </label>
                <Tag tone="neutral">{item.entry.type}</Tag>
                <Tag tone="neutral">{item.sourceLabel}</Tag>
                {item.entry.url ? (
                  <code className="settings-break-all">{item.entry.url}</code>
                ) : item.entry.command ? (
                  <code className="settings-break-all">
                    {[item.entry.command, ...(item.entry.args ?? [])].join(' ')}
                  </code>
                ) : null}
              </div>
              {item.entry.warnings.map((w, idx) => (
                <div key={`${item.key}-w-${idx}`} className="muted small">
                  Warning ({w.code}): {w.message}
                </div>
              ))}
            </div>
          ))}
        </div>
      ) : null}

      {errors.length > 0 ? (
        <Banner tone="danger">
          <div className="settings-stack-sm">
            <strong>Rejected entries ({errors.length}):</strong>
            {errors.map((err, idx) => (
              <div key={`${err.name}-e-${idx}`}>
                <code>{err.name}</code>: {err.message}
              </div>
            ))}
          </div>
        </Banner>
      ) : null}
    </SectionCard>
  )
}
