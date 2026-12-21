import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import {
  MAX_MEMORY_CONTENT_LENGTH,
  MEMORY_CATEGORIES,
  type MemoryCategory,
  type MemoryListResponse,
  type UserMemory,
} from '@overseeker/shared'
import {
  clearMemories,
  createMemory,
  deleteMemory,
  errorMessage,
  getMemories,
  updateMemory,
  updateMemorySettings,
} from '../api.js'
import { Banner, ButtonGroup, EmptyState, SectionCard, Switch, Tag } from '../ui/index.js'
import { Hint } from './Hint.js'

const CATEGORY_LABELS: Record<MemoryCategory, string> = {
  fact: 'Fact',
  preference: 'Preference',
  context: 'Context',
}

/** Per-user cross-chat memory settings and editor (Account panel). */
export function MemoryManager() {
  const [data, setData] = useState<MemoryListResponse | null>(null)
  const [newContent, setNewContent] = useState('')
  const [newCategory, setNewCategory] = useState<MemoryCategory>('preference')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editContent, setEditContent] = useState('')
  const [editCategory, setEditCategory] = useState<MemoryCategory>('fact')
  const [confirmClear, setConfirmClear] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    let active = true
    void getMemories()
      .then((res) => {
        if (active) setData(res)
      })
      .catch((err: unknown) => {
        if (active) setError(errorMessage(err))
      })
    return () => {
      active = false
    }
  }, [])

  async function handleToggleSetting(field: 'enabled' | 'autoExtract', value: boolean) {
    if (!data || busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const updated = await updateMemorySettings({ [field]: value })
      setData((prev) => (prev ? { ...prev, ...updated } : prev))
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleAdd(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const trimmed = newContent.trim()
    if (!trimmed) {
      setError('Enter something to remember.')
      return
    }
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const created = await createMemory({ content: trimmed, category: newCategory })
      setData((prev) => (prev ? { ...prev, memories: [created, ...prev.memories] } : prev))
      setNewContent('')
      setNotice('Saved to memory.')
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  function startEdit(memory: UserMemory) {
    setEditingId(memory.id)
    setEditContent(memory.content)
    setEditCategory(memory.category)
    setError('')
    setNotice('')
  }

  async function handleSaveEdit(memoryId: string) {
    if (busy) return
    const trimmed = editContent.trim()
    if (!trimmed) {
      setError('Memory text cannot be empty.')
      return
    }
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const updated = await updateMemory(memoryId, {
        content: trimmed,
        category: editCategory,
      })
      setData((prev) =>
        prev
          ? { ...prev, memories: prev.memories.map((m) => (m.id === memoryId ? updated : m)) }
          : prev,
      )
      setEditingId(null)
      setNotice('Memory updated.')
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleToggleMemory(memory: UserMemory) {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const updated = await updateMemory(memory.id, { enabled: !memory.enabled })
      setData((prev) =>
        prev
          ? { ...prev, memories: prev.memories.map((m) => (m.id === memory.id ? updated : m)) }
          : prev,
      )
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleDelete(memoryId: string) {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await deleteMemory(memoryId)
      setData((prev) =>
        prev ? { ...prev, memories: prev.memories.filter((m) => m.id !== memoryId) } : prev,
      )
      if (editingId === memoryId) setEditingId(null)
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleApproveAllPending() {
    if (!data || busy) return
    const pending = data.memories.filter((m) => m.source === 'assistant' && !m.enabled)
    if (pending.length === 0) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const updatedList = await Promise.all(
        pending.map((m) => updateMemory(m.id, { enabled: true })),
      )
      const byId = new Map(updatedList.map((m) => [m.id, m]))
      setData((prev) =>
        prev
          ? { ...prev, memories: prev.memories.map((m) => byId.get(m.id) ?? m) }
          : prev,
      )
      setNotice(`Approved ${updatedList.length} suggested ${updatedList.length === 1 ? 'memory' : 'memories'}.`)
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleClearAll() {
    if (busy) return
    if (!confirmClear) {
      setConfirmClear(true)
      return
    }
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const res = await clearMemories()
      setData((prev) => (prev ? { ...prev, memories: [] } : prev))
      setConfirmClear(false)
      setEditingId(null)
      setNotice(`Cleared ${res.deleted} remembered ${res.deleted === 1 ? 'item' : 'items'}.`)
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <SectionCard
      title="Cross-chat memory"
      ariaLabel="Cross-chat memory"
      description="Keep concise facts or working preferences here so fresh chats start warm without repeating yourself."
      actions={
        <Hint text="Per-user facts and preferences injected into new conversations across every device. Never shared with other org members." />
      }
    >
      {data === null ? (
        <p className="muted small settings-zero-margin">Loading memories…</p>
      ) : (
        <>
          <div className="settings-subbox">
            <Switch
              checked={data.enabled}
              disabled={busy}
              onCheckedChange={(checked) => void handleToggleSetting('enabled', checked)}
              label="Inject remembered facts into new sessions"
            />
            <Switch
              checked={data.enabled && data.autoExtract}
              disabled={busy || !data.enabled}
              onCheckedChange={(checked) => void handleToggleSetting('autoExtract', checked)}
              label="Automatically suggest memories from chats (you approve before use)"
              description={
                data.enabled
                  ? 'Overseeker asks the assistant to emit durable preferences and facts at the end of chats. Suggested items appear in chat and here for 1-click approval.'
                  : 'Turn on cross-chat memory above to allow automatic memory suggestions.'
              }
            />
          </div>

          {data.memories.some((m) => m.source === 'assistant' && !m.enabled) ? (
            <Banner
              tone="accent"
              action={
                <button
                  type="button"
                  className="primary small"
                  disabled={busy}
                  onClick={() => void handleApproveAllPending()}
                >
                  Approve all pending (
                  {data.memories.filter((m) => m.source === 'assistant' && !m.enabled).length})
                </button>
              }
            >
              Suggested memories are waiting for your review before being injected into future chats.
            </Banner>
          ) : null}

          <form className="member-form account-form" onSubmit={handleAdd}>
            <div className="field field-wide">
              <label htmlFor="memory-new-content">Add memory</label>
              <input
                id="memory-new-content"
                type="text"
                value={newContent}
                maxLength={MAX_MEMORY_CONTENT_LENGTH}
                placeholder="e.g. Prefer TypeScript strict mode and concise PR summaries"
                disabled={busy}
                onChange={(e) => {
                  setNewContent(e.target.value)
                  setError('')
                }}
              />
            </div>
            <div className="member-form-actions">
              <select
                aria-label="Memory category"
                value={newCategory}
                disabled={busy}
                onChange={(e) => setNewCategory(e.target.value as MemoryCategory)}
              >
                {MEMORY_CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>
                    {CATEGORY_LABELS[cat]}
                  </option>
                ))}
              </select>
              <button type="submit" className="primary" disabled={busy || !newContent.trim()}>
                Remember
              </button>
              {data.memories.length > 0 ? (
                <button
                  type="button"
                  className="ghost danger small"
                  disabled={busy}
                  onClick={() => void handleClearAll()}
                >
                  {confirmClear ? 'Click again to clear all' : `Clear all (${data.memories.length})`}
                </button>
              ) : null}
            </div>
          </form>

          {data.memories.length === 0 ? (
            <EmptyState
              title="Nothing remembered yet"
              description="Add facts or working preferences above so fresh chats start with your context."
            />
          ) : (
            <ul className="list">
              {data.memories.map((memory) => (
                <li key={memory.id} className="session-row">
                  {editingId === memory.id ? (
                    <div className="field settings-grow">
                      <input
                        type="text"
                        value={editContent}
                        maxLength={MAX_MEMORY_CONTENT_LENGTH}
                        disabled={busy}
                        onChange={(e) => setEditContent(e.target.value)}
                      />
                      <div className="member-form-actions">
                        <select
                          aria-label="Edit category"
                          value={editCategory}
                          disabled={busy}
                          onChange={(e) => setEditCategory(e.target.value as MemoryCategory)}
                        >
                          {MEMORY_CATEGORIES.map((cat) => (
                            <option key={cat} value={cat}>
                              {CATEGORY_LABELS[cat]}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="primary small"
                          disabled={busy || !editContent.trim()}
                          onClick={() => void handleSaveEdit(memory.id)}
                        >
                          Save
                        </button>
                        <button
                          type="button"
                          className="ghost small"
                          disabled={busy}
                          onClick={() => setEditingId(null)}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="settings-item-main">
                        <div className="settings-item-title-row">
                          <Tag tone="neutral">{CATEGORY_LABELS[memory.category]}</Tag>
                          {memory.source === 'assistant' ? <Tag tone="accent">Learned</Tag> : null}
                          {memory.source === 'assistant' && !memory.enabled ? (
                            <Tag tone="warn">Pending approval</Tag>
                          ) : !memory.enabled ? (
                            <Tag tone="neutral">Muted</Tag>
                          ) : null}
                        </div>
                        <span className={memory.enabled ? 'small' : 'small muted'}>
                          {memory.content}
                        </span>
                      </div>
                      <ButtonGroup>
                        <button
                          type="button"
                          className={
                            memory.source === 'assistant' && !memory.enabled
                              ? 'primary small'
                              : 'ghost small'
                          }
                          disabled={busy}
                          onClick={() => void handleToggleMemory(memory)}
                        >
                          {memory.enabled
                            ? 'Mute'
                            : memory.source === 'assistant'
                              ? 'Approve'
                              : 'Enable'}
                        </button>
                        <button
                          type="button"
                          className="ghost small"
                          disabled={busy}
                          onClick={() => startEdit(memory)}
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          className="ghost danger small"
                          disabled={busy}
                          onClick={() => void handleDelete(memory.id)}
                        >
                          Delete
                        </button>
                      </ButtonGroup>
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {error ? <Banner tone="danger">{error}</Banner> : null}
      {notice ? <Banner tone="ok">{notice}</Banner> : null}
    </SectionCard>
  )
}
