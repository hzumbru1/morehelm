import { useRef, useState } from 'react'
import type { ChangeEvent } from 'react'
import type {
  McpBundleStats,
  McpImportError,
  McpUserConfigField,
  NativeOAuthConnectorProvider,
  ParsedMcpImportEntry,
  StarterCatalogItem,
} from '@morehelm/shared'
import { STARTER_MCP_CATALOG } from '@morehelm/shared'
import {
  errorMessage,
  previewMcpImport,
  saveMcpServer,
  uploadMcpServerBundle,
} from '../api.js'
import { Banner, ButtonGroup, SectionCard, Tag } from '../ui/index.js'
import { DEFAULT_MCPB_MAX_BYTES } from './McpbDropzone.js'

interface StagedImportEntry {
  key: string
  slug: string
  sourceLabel: string
  entry: ParsedMcpImportEntry
  displayName?: string
  description?: string
  userConfig?: McpUserConfigField[]
  archiveBase64?: string
  archiveFilename?: string
  bundleStats?: McpBundleStats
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

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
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
      manifest?: {
        entryPoint: string
        displayName?: string
        description?: string
        userConfig?: McpUserConfigField[]
      }
      bundleStats?: McpBundleStats
    },
    replace: boolean,
    archive?: { archiveBase64: string; filename: string },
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
      const userConfig = entry.userConfig ?? res.manifest?.userConfig
      const displayName = entry.displayName ?? res.manifest?.displayName
      const description = entry.description ?? res.manifest?.description
      nextEntries.push({
        key: `${sourceLabel}:${slug}:${entry.type}:${entry.url ?? entry.command ?? ''}`,
        slug,
        sourceLabel,
        entry: patchedEntry,
        ...(displayName ? { displayName } : {}),
        ...(description ? { description } : {}),
        ...(userConfig && userConfig.length > 0 ? { userConfig } : {}),
        ...(archive && entry.type === 'local'
          ? { archiveBase64: archive.archiveBase64, archiveFilename: archive.filename }
          : {}),
        ...(res.bundleStats ? { bundleStats: res.bundleStats } : {}),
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
        if (file.size === 0) {
          newErrors.push({
            name: file.name,
            message: 'file is empty; choose a valid .mcpb or .json file',
          })
          continue
        }
        if (file.size > DEFAULT_MCPB_MAX_BYTES) {
          newErrors.push({
            name: file.name,
            message: `file (${formatByteSize(file.size)}) exceeds the 25 MiB upload limit`,
          })
          continue
        }
        const lower = file.name.toLowerCase()
        if (lower.endsWith('.mcpb') || lower.endsWith('.zip')) {
          const buf = await file.arrayBuffer()
          const archiveBase64 = bufferToBase64(buf)
          const res = await previewMcpImport({
            format: 'mcpb-archive',
            archiveBase64,
          })
          appendResult(file.name, res, false, { archiveBase64, filename: file.name })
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
    let anyDefinitionSaved = false
    let uploadedBundleCount = 0

    for (const item of chosen) {
      try {
        const metaPayload = {
          ...(item.displayName ? { displayName: item.displayName } : {}),
          ...(item.description ? { description: item.description } : {}),
          ...(item.userConfig && item.userConfig.length > 0
            ? { userConfig: item.userConfig }
            : {}),
        }
        if (item.entry.type === 'remote') {
          if (!item.entry.url) {
            saveErrors.push({ name: item.slug, message: 'remote MCP entry is missing url' })
            continue
          }
          await saveMcpServer(item.slug, {
            type: 'remote',
            url: item.entry.url,
            enabled: true,
            ...metaPayload,
          })
          anyDefinitionSaved = true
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
            ...metaPayload,
          })
          anyDefinitionSaved = true

          if (item.archiveBase64) {
            try {
              await uploadMcpServerBundle(item.slug, {
                archiveBase64: item.archiveBase64,
                filename: item.archiveFilename ?? `${item.slug}.mcpb`,
              })
              uploadedBundleCount += 1
            } catch (bundleErr: unknown) {
              saveErrors.push({
                name: item.slug,
                message: `Saved server definition, but uploading the .mcpb bundle failed: ${errorMessage(bundleErr)}. Click Import & save again to retry.`,
              })
              continue
            }
          }
        }
        savedSlugs.push(item.slug)
      } catch (err: unknown) {
        saveErrors.push({ name: item.slug, message: errorMessage(err) })
      }
    }

    if (anyDefinitionSaved) {
      onImported?.()
    }
    if (savedSlugs.length > 0) {
      const savedSet = new Set(savedSlugs)
      setStaged((prev) => prev.filter((item) => !savedSet.has(item.slug)))
      const bundleNote =
        uploadedBundleCount > 0
          ? ` Uploaded ${uploadedBundleCount} self-contained .mcpb bundle${uploadedBundleCount === 1 ? '' : 's'} for automatic device unpacking.`
          : ''
      setNotice(
        `Added ${savedSlugs.length} MCP server${savedSlugs.length === 1 ? '' : 's'} to the org allowlist (${savedSlugs.join(', ')}).${bundleNote} Members can enable them in 1 click from the Extensions Gallery.`,
      )
    }
    if (saveErrors.length > 0) {
      setErrors(saveErrors)
    }
    setSaving(false)
  }

  function handleStageStarterItem(item: StarterCatalogItem) {
    if (!item.mcp) return
    const slug = item.mcp.slug
    const fieldKeys = item.mcp.userConfig?.map((u) => u.targetKey ?? u.key) ?? []
    const warnings: ParsedMcpImportEntry['warnings'] =
      item.mcp.type === 'local'
        ? [
            {
              code: 'local-execution',
              message:
                item.mcp.credentialHint ??
                'Runs locally on each member device when enabled.',
            },
          ]
        : []
    const stagedItem: StagedImportEntry = {
      key: `starter:${slug}`,
      slug,
      sourceLabel: 'Starter catalog',
      displayName: item.name,
      description: item.description,
      ...(item.mcp.userConfig && item.mcp.userConfig.length > 0
        ? { userConfig: item.mcp.userConfig }
        : {}),
      entry: {
        name: slug,
        ...(item.mcp.type === 'remote'
          ? { type: 'remote' as const, url: item.mcp.url, envKeys: [], headerKeys: fieldKeys }
          : {
              type: 'local' as const,
              command: item.mcp.command,
              args: item.mcp.args,
              envKeys: fieldKeys,
              headerKeys: [],
            }),
        warnings,
        ...(item.mcp.userConfig ? { userConfig: item.mcp.userConfig } : {}),
      },
      selected: true,
    }
    setStaged((prev) => {
      const bySlug = new Map(prev.map((row) => [row.slug, row]))
      bySlug.set(slug, stagedItem)
      return Array.from(bySlug.values())
    })
    setNotice(`Staged "${item.name}" below. Review and click Import & save to add it to the org allowlist.`)
    setError('')
  }

  function scrollToConnectorSection(
    section?: 'oauth-connectors' | 'activepieces',
    presetProvider?: NativeOAuthConnectorProvider,
  ) {
    if (section === 'oauth-connectors' && presetProvider) {
      window.dispatchEvent(
        new CustomEvent('morehelm:select-oauth-preset', { detail: presetProvider }),
      )
    }
    const id = section === 'activepieces' ? 'activepieces-section' : 'oauth-connectors-section'
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  const selectedCount = staged.filter((item) => item.selected).length

  return (
    <SectionCard
      title="Import MCP configs, .mcpb bundles, or starter catalog (admins only)"
      description="Stage curated starter integrations, upload one or more .mcpb bundle archives (up to 25 MiB) / JSON files, or paste mcpServers JSON or manifest.json. Nothing is auto-enabled until an admin saves it to the workspace allowlist."
    >
      {error ? <Banner tone="danger">{error}</Banner> : null}
      {notice ? <Banner tone="ok">{notice}</Banner> : null}

      <div className="settings-subbox">
        <div className="settings-item-title-row">
          <strong className="small">Starter catalog (opt-in)</strong>
          <Tag tone="neutral">Admin approval required</Tag>
        </div>
        <span className="muted small">
          Device-local MCPs run directly on each member&apos;s own device (with per-user credentials
          under Account → MCP credentials). Hub connectors keep OAuth/API tokens sealed on the hub.
        </span>
        <ul className="list settings-list-flush">
          {STARTER_MCP_CATALOG.map((item) => {
            const alreadyStaged = Boolean(
              item.mcp && staged.some((row) => row.slug === item.mcp?.slug),
            )
            return (
              <li key={item.id} className="settings-item-row">
                <div className="settings-item-main">
                  <div className="settings-item-title-row">
                    <strong>{item.name}</strong>
                    <Tag tone="neutral">{item.category}</Tag>
                    <Tag tone={item.execution === 'hub-connector' ? 'accent' : 'neutral'}>
                      {item.execution === 'hub-connector'
                        ? 'Hub proxy'
                        : item.mcp?.type === 'remote'
                          ? 'Hosted'
                          : 'Runs on user device'}
                    </Tag>
                  </div>
                  <div className="muted small">{item.description}</div>
                </div>
                <ButtonGroup>
                  {item.execution === 'hub-connector' ? (
                    <button
                      type="button"
                      className="secondary small"
                      onClick={() =>
                        scrollToConnectorSection(item.setupSection, item.oauthPresetProvider)
                      }
                    >
                      Configure below
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="secondary small"
                      disabled={saving || busy || alreadyStaged}
                      onClick={() => handleStageStarterItem(item)}
                    >
                      {alreadyStaged ? 'Staged' : 'Stage'}
                    </button>
                  )}
                </ButtonGroup>
              </li>
            )
          })}
        </ul>
      </div>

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
                {item.bundleStats ? (
                  <Tag tone="neutral">
                    {formatByteSize(item.bundleStats.sizeBytes)} · {item.bundleStats.entryCount}{' '}
                    file{item.bundleStats.entryCount === 1 ? '' : 's'}
                  </Tag>
                ) : null}
                {item.bundleStats?.usesDirname ? (
                  <Tag tone="accent">Self-contained bundle</Tag>
                ) : null}
                {item.userConfig && item.userConfig.length > 0 ? (
                  <Tag tone="accent">
                    {item.userConfig.length} user field{item.userConfig.length === 1 ? '' : 's'}
                  </Tag>
                ) : null}
                {item.entry.url ? (
                  <code className="settings-break-all">{item.entry.url}</code>
                ) : item.entry.command ? (
                  <code className="settings-break-all">
                    {[item.entry.command, ...(item.entry.args ?? [])].join(' ')}
                  </code>
                ) : null}
              </div>
              {item.userConfig && item.userConfig.length > 0 ? (
                <div className="muted small">
                  Per-user fields preserved for 1-click enable:{' '}
                  {item.userConfig
                    .map((f) => `${f.label} (${f.targetKey ?? f.key}${f.required ? ', required' : ''})`)
                    .join(', ')}
                </div>
              ) : null}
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
