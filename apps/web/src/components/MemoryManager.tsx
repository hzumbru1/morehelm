import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import {
  MAX_MEMORY_CONTENT_LENGTH,
  MEMORY_CATEGORIES,
  isPendingMemory,
  type MemoryCategory,
  type MemoryListResponse,
  type MemorySettings,
  type UserMemory,
} from '@morehelm/shared'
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

type MemoryListWithApproval = MemoryListResponse & { requireApproval?: boolean }

/** What the memory switches add up to, in one plain sentence. */
function memoryStatus(settings: MemoryListWithApproval): string {
  if (!settings.enabled) return 'Memory is off. Nothing here is used in your chats, and nothing new is saved.'
  if (!settings.autoExtract) {
    return 'Memory is on. Saved entries are used in your chats; automatic learning is off.'
  }
  return settings.requireApproval
    ? 'Memory is on. New suggestions wait for your approval before they are used.'
    : 'Memory is on. Useful facts save automatically in regular chats (never in Temporary chats).'
}

/** Per-user cross-chat memory settings and editor (Account panel). */
export function MemoryManager() {
  const [data, setData] = useState<MemoryListWithApproval | null>(null)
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
        if (!active) return
        const ext = res as MemoryListWithApproval
        setData({
          ...ext,
          requireApproval: Boolean(ext.requireApproval),
        })
      })
      .catch((err: unknown) => {
        if (active) setError(errorMessage(err))
      })
    return () => {
      active = false
    }
  }, [])

  async function handleToggleSetting(
    field: 'enabled' | 'autoExtract' | 'requireApproval',
    value: boolean,
  ) {
    if (!data || busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      // Include current autoExtract alongside requireApproval so servers predating
      // the requireApproval setting still accept PUT /api/memories/settings cleanly.
      const patch =
        field === 'requireApproval'
          ? ({ autoExtract: data.autoExtract, requireApproval: value } as Partial<MemorySettings>)
          : { [field]: value }
      const updated = (await updateMemorySettings(patch)) as MemorySettings & {
        requireApproval?: boolean
      }
      setData((prev) =>
        prev
          ? {
              ...prev,
              ...updated,
              requireApproval:
                updated.requireApproval !== undefined
                  ? Boolean(updated.requireApproval)
                  : field === 'requireApproval'
                    ? value
                    : Boolean(prev.requireApproval),
            }
          : prev,
      )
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

  async function handleSaveEdit(memory: UserMemory) {
    const memoryId = memory.id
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
        // Rewording a suggestion and pressing Save is saving it.
        ...(isPendingMemory(memory) ? { enabled: true } : {}),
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
    const pending = data.memories.filter(isPendingMemory)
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
      setNotice(`Saved ${updatedList.length} ${updatedList.length === 1 ? 'suggestion' : 'suggestions'}.`)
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

  const pendingCount = data?.memories.filter(isPendingMemory).length ?? 0

  return (
    <SectionCard
      id="account-memory"
      title="Memory"
      ariaLabel="Memory"
      description="Facts and preferences remembered across chats. Private to you."
      actions={
        <Hint text="Used in your chats on every computer. Temporary chats neither use nor add to it." />
      }
    >
      {data === null ? (
        <p className="muted small settings-zero-margin">Loading memories…</p>
      ) : (
        <>
          <p className="small settings-zero-margin" role="status">
            {memoryStatus(data)}
          </p>
          <div className="settings-subbox">
            <Switch
              checked={data.enabled}
              disabled={busy}
              onCheckedChange={(checked) => void handleToggleSetting('enabled', checked)}
              label="Use memory in my chats"
            />
            <Switch
              checked={data.enabled && data.autoExtract}
              disabled={busy || !data.enabled}
              onCheckedChange={(checked) => void handleToggleSetting('autoExtract', checked)}
              label="Learn from regular chats"
              description={
                data.enabled
                  ? 'Automatically capture durable preferences and context from your chats.'
                  : 'Turn on memory above to enable learning.'
              }
            />
            <Switch
              checked={data.enabled && data.autoExtract && Boolean(data.requireApproval)}
              disabled={busy || !data.enabled || !data.autoExtract}
              onCheckedChange={(checked) => void handleToggleSetting('requireApproval', checked)}
              label="Require approval before saving memories"
              description={
                !data.enabled || !data.autoExtract
                  ? 'Turn on memory and learning above to configure approval.'
                  : 'Off by default so clean preferences save right away. Turn on to review each item first.'
              }
            />
          </div>

          {pendingCount > 0 ? (
            <Banner
              tone="accent"
              action={
                <button
                  type="button"
                  className="primary small"
                  disabled={busy}
                  onClick={() => void handleApproveAllPending()}
                >
                  Save all ({pendingCount})
                </button>
              }
            >
              Suggestions are waiting for your answer. They are not used until you save them.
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
                        aria-label="Edit memory"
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
                          onClick={() => void handleSaveEdit(memory)}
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
                          {isPendingMemory(memory) ? (
                            <Tag tone="warn">Not saved yet</Tag>
                          ) : !memory.enabled ? (
                            <Tag tone="neutral">Off</Tag>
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
                            isPendingMemory(memory) ? 'primary small' : 'ghost small'
                          }
                          disabled={busy}
                          onClick={() => void handleToggleMemory(memory)}
                        >
                          {memory.enabled ? 'Turn off' : isPendingMemory(memory) ? 'Save' : 'Turn on'}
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
