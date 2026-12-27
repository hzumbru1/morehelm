import { useState } from 'react'
import type { FormEvent } from 'react'
import type { SavedPrompt } from '@morehelm/shared'
import { errorMessage } from '../api.js'
import { Banner, ButtonGroup, EmptyState } from '../ui/index.js'

export interface SavedPromptInput {
  name: string
  body: string
  /** Absent on create = unset; `null` on update clears the description. */
  description?: string | null
}

interface SavedPromptManagerProps {
  prompts: SavedPrompt[]
  /** Label for the section, e.g. "My prompts" / "Project prompts". */
  title: string
  /** Show the prompts without the forms and buttons that change them. */
  readOnly?: boolean
  onCreate: (input: SavedPromptInput) => Promise<void>
  onUpdate: (id: string, input: SavedPromptInput) => Promise<void>
  onDelete: (id: string) => Promise<void>
}

/**
 * CRUD UI for one saved-prompt scope (user prompts in Account, project
 * prompts in the project view). The parent owns the list and the API calls;
 * this component owns the forms and surfaces server validation errors verbatim.
 */
export function SavedPromptManager({ prompts, title, readOnly = false, onCreate, onUpdate, onDelete }: SavedPromptManagerProps) {
  const [createName, setCreateName] = useState('')
  const [createBody, setCreateBody] = useState('')
  const [createDescription, setCreateDescription] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  const [editBody, setEditBody] = useState('')
  const [editDescription, setEditDescription] = useState('')
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null)

  async function run(action: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await action()
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const name = createName.trim()
    if (!name || !createBody.trim()) {
      setError('Name and body are required.')
      return
    }
    void run(async () => {
      const description = createDescription.trim()
      await onCreate({ name, body: createBody, ...(description ? { description } : {}) })
      setCreateName('')
      setCreateBody('')
      setCreateDescription('')
    })
  }

  function startEdit(prompt: SavedPrompt) {
    setEditingId(prompt.id)
    setEditName(prompt.name)
    setEditBody(prompt.body)
    setEditDescription(prompt.description ?? '')
    setError('')
    setConfirmingDeleteId(null)
  }

  function handleSaveEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!editingId) return
    const name = editName.trim()
    if (!name || !editBody.trim()) {
      setError('Name and body are required.')
      return
    }
    void run(async () => {
      const description = editDescription.trim()
      await onUpdate(editingId, { name, body: editBody, description: description || null })
      setEditingId(null)
    })
  }

  return (
    <div className="saved-prompts">
      <div className="settings-stack-sm">
        <strong className="ui-card-title">{title}</strong>
        <p className="muted small settings-zero-margin">
          Type <code>/name</code> at the start of the chat composer to insert one. Bodies may contain{' '}
          <code>{'{{variable}}'}</code> placeholders — the first is selected on insert so you can type over it.
        </p>
      </div>
      {error ? <Banner tone="danger">{error}</Banner> : null}

      {prompts.length === 0 ? (
        <EmptyState
          title="No saved prompts yet"
          description={
            readOnly
              ? 'People who can edit this project can add prompts here.'
              : 'Add a prompt below and type /name in the chat composer to reuse it.'
          }
        />
      ) : (
        <ul className="saved-prompt-list">
          {prompts.map((prompt) => (
            <li key={prompt.id} className="saved-prompt-row">
              <span className="slash-name">/{prompt.name}</span>
              {prompt.description ? <span className="muted small">{prompt.description}</span> : null}
              <span className="spacer" />
              {readOnly ? null : (
                <ButtonGroup>
                  <button type="button" className="ghost small" disabled={busy} onClick={() => startEdit(prompt)}>
                    Edit
                  </button>
                  {confirmingDeleteId === prompt.id ? (
                    <button
                      type="button"
                      className="danger small"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await onDelete(prompt.id)
                          setConfirmingDeleteId(null)
                          if (editingId === prompt.id) setEditingId(null)
                        })
                      }
                    >
                      Confirm delete
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="ghost danger small"
                      disabled={busy}
                      onClick={() => setConfirmingDeleteId(prompt.id)}
                    >
                      Delete
                    </button>
                  )}
                </ButtonGroup>
              )}
            </li>
          ))}
        </ul>
      )}

      {readOnly ? null : editingId ? (
        <form className="member-form" onSubmit={handleSaveEdit} aria-label="Edit saved prompt">
          <div className="field">
            <label htmlFor={`prompt-edit-name-${editingId}`}>Name (slash command)</label>
            <input
              id={`prompt-edit-name-${editingId}`}
              value={editName}
              disabled={busy}
              spellCheck={false}
              onChange={(event) => setEditName(event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor={`prompt-edit-description-${editingId}`}>Description (optional)</label>
            <input
              id={`prompt-edit-description-${editingId}`}
              value={editDescription}
              disabled={busy}
              onChange={(event) => setEditDescription(event.target.value)}
            />
          </div>
          <div className="field field-wide">
            <label htmlFor={`prompt-edit-body-${editingId}`}>Body</label>
            <textarea
              id={`prompt-edit-body-${editingId}`}
              value={editBody}
              rows={4}
              disabled={busy}
              onChange={(event) => setEditBody(event.target.value)}
            />
          </div>
          <div className="member-form-actions">
            <button type="submit" className="primary" disabled={busy}>
              Save prompt
            </button>
            <button type="button" className="ghost" disabled={busy} onClick={() => setEditingId(null)}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <form className="member-form" onSubmit={handleCreate} aria-label="Create saved prompt">
          <div className="field">
            <label>Name (slash command)</label>
            <input
              value={createName}
              disabled={busy}
              spellCheck={false}
              placeholder="review"
              onChange={(event) => setCreateName(event.target.value)}
            />
          </div>
          <div className="field">
            <label>Description (optional)</label>
            <input
              value={createDescription}
              disabled={busy}
              placeholder="Code review checklist"
              onChange={(event) => setCreateDescription(event.target.value)}
            />
          </div>
          <div className="field field-wide">
            <label>Body</label>
            <textarea
              value={createBody}
              rows={4}
              disabled={busy}
              placeholder={'Review {{file}} for correctness and simplicity.'}
              onChange={(event) => setCreateBody(event.target.value)}
            />
          </div>
          <div className="member-form-actions">
            <button type="submit" className="primary" disabled={busy}>
              Add prompt
            </button>
          </div>
        </form>
      )}
    </div>
  )
}
