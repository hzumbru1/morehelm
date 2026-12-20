import { useEffect, useState } from 'react'
import type {
  ContextBlockEntry,
  ContextSnapshot,
  ContextSnapshotDiff,
  ToolSearchResult,
} from '@overseeker/shared'
import {
  errorMessage,
  getContextInspector,
  previewContextBlocks,
  saveSteeringNote,
  searchConversationTools,
} from '../api.js'
import { Banner, Button, Dialog, Input, Tag, Textarea } from '../ui/index.js'
import type { TagTone } from '../ui/index.js'

export interface ContextInspectorProps {
  conversationId: string
  draftText: string
  canEdit: boolean
  onClose: () => void
}

function statusTagTone(status: ContextBlockEntry['status']): TagTone {
  if (status === 'dropped' || status === 'truncated') return 'warn'
  return 'ok'
}

export function ContextInspector({
  conversationId,
  draftText,
  canEdit,
  onClose,
}: ContextInspectorProps) {
  const [latest, setLatest] = useState<ContextSnapshot | null>(null)
  const [diff, setDiff] = useState<ContextSnapshotDiff | null>(null)
  const [steeringNote, setSteeringNote] = useState('')
  const [budgetTokens, setBudgetTokens] = useState('')
  const [previewBlocks, setPreviewBlocks] = useState<ContextBlockEntry[] | null>(null)
  const [previewTotal, setPreviewTotal] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [previewing, setPreviewing] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [toolQuery, setToolQuery] = useState('')
  const [toolResult, setToolResult] = useState<ToolSearchResult | null>(null)
  const [searchingTools, setSearchingTools] = useState(false)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    void getContextInspector(conversationId)
      .then((res) => {
        if (cancelled) return
        setLatest(res.latest)
        setDiff(res.diff)
        setSteeringNote(res.steeringNote ?? '')
        setBudgetTokens(res.steeringNoteBudgetTokens ? String(res.steeringNoteBudgetTokens) : '')
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [conversationId])

  async function handlePreview() {
    setPreviewing(true)
    setError('')
    try {
      const res = await previewContextBlocks(conversationId, {
        text: draftText,
        steeringNote: steeringNote.trim() || null,
      })
      setPreviewBlocks(res.blocks)
      setPreviewTotal(res.totalEstimatedTokens)
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setPreviewing(false)
    }
  }

  async function handleSaveSteering() {
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const trimmedBudget = budgetTokens.trim()
      const parsedBudget =
        trimmedBudget.length > 0 ? Number.parseInt(trimmedBudget, 10) : null
      const res = await saveSteeringNote(conversationId, {
        steeringNote: steeringNote.trim() || null,
        budgetTokens: parsedBudget !== null && Number.isFinite(parsedBudget) ? parsedBudget : null,
      })
      setSteeringNote(res.steeringNote ?? '')
      setBudgetTokens(res.steeringNoteBudgetTokens ? String(res.steeringNoteBudgetTokens) : '')
      setNotice('Steering note saved. It is pinned near the end of every new prompt.')
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  async function handleToolSearch() {
    setSearchingTools(true)
    setError('')
    try {
      const res = await searchConversationTools(conversationId, { query: toolQuery })
      setToolResult(res)
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setSearchingTools(false)
    }
  }

  const displayedBlocks = previewBlocks ?? latest?.blocks ?? []
  const displayedTotal = previewTotal ?? latest?.totalEstimatedTokens ?? null

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose()
      }}
      title="Context inspector"
      description="Shows every named block assembled into a prompt (token counts are heuristic estimates, chars ÷ 4, never exact tokenizer counts)."
      ariaLabel="Context inspector"
      size="lg"
      footer={
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
      }
    >
      <div className="context-inspector-body">
        {error ? (
          <Banner tone="danger" role="alert">
            {error}
          </Banner>
        ) : null}
        {notice ? (
          <Banner tone="ok" role="status">
            {notice}
          </Banner>
        ) : null}

        {canEdit ? (
          <div className="context-inspector-section">
            <strong>Steering note</strong>
            <span className="muted small">
              Pinned at the end of the prompt so long sessions keep it in focus.
            </span>
            <Textarea
              rows={2}
              value={steeringNote}
              placeholder="Optional short instruction to keep at the end of every prompt…"
              onChange={(e) => setSteeringNote(e.target.value)}
            />
            <div className="context-inspector-controls">
              <label className="muted small context-budget-label">
                <span>Budget (est. tokens):</span>
                <Input
                  type="number"
                  min={50}
                  max={2000}
                  value={budgetTokens}
                  placeholder="500"
                  className="context-budget-input"
                  onChange={(e) => setBudgetTokens(e.target.value)}
                />
              </label>
              <Button variant="primary" disabled={saving} onClick={() => void handleSaveSteering()}>
                {saving ? 'Saving…' : 'Save note'}
              </Button>
              <Button
                variant="secondary"
                disabled={previewing}
                onClick={() => void handlePreview()}
              >
                {previewing ? 'Previewing…' : 'Preview next prompt'}
              </Button>
            </div>
          </div>
        ) : null}

        <div className="context-inspector-section">
          <div className="context-inspector-section-head">
            <strong>{previewBlocks ? 'Next prompt preview' : 'Last recorded run'}</strong>
            {displayedTotal !== null ? (
              <span className="muted small">~{displayedTotal} est. tokens</span>
            ) : null}
          </div>

          {loading ? (
            <p className="muted small">Loading…</p>
          ) : displayedBlocks.length === 0 ? (
            <p className="muted small">
              No snapshot recorded yet. Send a message or click Preview next prompt.
            </p>
          ) : (
            <div className="context-block-list">
              {displayedBlocks.map((block) => (
                <div key={block.id} className="context-block-row">
                  <div className="context-block-main">
                    <span className="context-block-label">{block.label}</span>{' '}
                    <span className="muted small">
                      ({block.placement} · {block.kind})
                    </span>
                    {block.meta ? <div className="muted small">{block.meta}</div> : null}
                    {block.reason ? <div className="muted small">{block.reason}</div> : null}
                  </div>
                  <div className="context-block-meta">
                    <span className="muted small">~{block.estimatedTokens} est.</span>
                    <Tag tone={statusTagTone(block.status)}>{block.status}</Tag>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {!previewBlocks && diff && diff.items.length > 0 ? (
          <div className="context-inspector-section">
            <strong>
              Diff vs previous run ({diff.totalDeltaTokens >= 0 ? '+' : ''}
              {diff.totalDeltaTokens} est. tokens)
            </strong>
            {diff.items.map((item) => (
              <div key={item.id} className="muted small context-diff-row">
                <span>
                  {item.label} ({item.change})
                </span>
                <span>
                  {item.deltaTokens >= 0 ? '+' : ''}
                  {item.deltaTokens} est.
                </span>
              </div>
            ))}
          </div>
        ) : null}

        {canEdit ? (
          <div className="context-inspector-section">
            <strong>Per-chat tool search</strong>
            <div className="context-tool-search-row">
              <Input
                type="search"
                aria-label="Search tools for this conversation"
                placeholder="Search your Activepieces tools (e.g. email, sharepoint)…"
                value={toolQuery}
                className="context-tool-search-input"
                onChange={(e) => setToolQuery(e.target.value)}
              />
              <Button
                variant="secondary"
                disabled={searchingTools}
                onClick={() => void handleToolSearch()}
              >
                {searchingTools ? 'Searching…' : 'Search tools'}
              </Button>
            </div>
            {toolResult ? (
              <div className="muted small context-tool-results">
                <div>
                  {toolResult.matched.length} matched of {toolResult.totalAvailable} eligible
                  {' · '}~{toolResult.usedEstimatedTokens} / {toolResult.budgetTokens} est. tokens
                  {toolResult.readOnly ? ' · read-only (Plan mode)' : ''}
                </div>
                {toolResult.matched.map((t) => (
                  <div key={t.name}>
                    <code>{t.name}</code> ({t.access}, ~{t.estimatedTokens} est.)
                  </div>
                ))}
                {toolResult.oversized.length > 0 ? (
                  <div>Refused (oversized): {toolResult.oversized.join(', ')}</div>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </Dialog>
  )
}
