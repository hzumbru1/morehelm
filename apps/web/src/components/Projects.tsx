import { useEffect, useRef, useState } from 'react'
import type { ChangeEvent, FormEvent } from 'react'
import type { ChatAttachment, Conversation, Project, SavedPrompt } from '@overseeker/shared'
import {
  ATTACHMENT_ACCEPT,
  createProject,
  createProjectPrompt,
  deleteProject,
  deleteProjectAttachment,
  deleteProjectPrompt,
  errorMessage,
  getProjectAttachment,
  listProjectAttachments,
  listProjectPrompts,
  updateProject,
  updateProjectPrompt,
  uploadProjectAttachment,
} from '../api.js'
import { SavedPromptManager } from './SavedPrompts.js'
import { Banner, EmptyState } from '../ui/index.js'

interface ProjectsPanelProps {
  projects: Project[]
  conversations: Conversation[]
  selectedConversationId: string | null
  onSelectConversation: (id: string) => void
  /** Re-fetch the project list (after create/edit/delete/upload). */
  onProjectsChanged: () => void
  /** Re-fetch the conversation list (after a delete unassigns conversations). */
  onConversationsChanged: () => void
}

export function ProjectsPanel({
  projects,
  conversations,
  selectedConversationId,
  onSelectConversation,
  onProjectsChanged,
  onConversationsChanged,
}: ProjectsPanelProps) {
  const [sectionOpen, setSectionOpen] = useState(false)
  const [creatingOpen, setCreatingOpen] = useState(false)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [createName, setCreateName] = useState('')
  const [createDescription, setCreateDescription] = useState('')
  const [createBusy, setCreateBusy] = useState(false)
  const [createError, setCreateError] = useState('')
  const [editName, setEditName] = useState('')
  const [editDescription, setEditDescription] = useState('')
  const [editInstructions, setEditInstructions] = useState('')
  const [editBusy, setEditBusy] = useState(false)
  const [editError, setEditError] = useState('')
  const [editSaved, setEditSaved] = useState(false)
  const [attachments, setAttachments] = useState<ChatAttachment[]>([])
  const [attachmentsLoading, setAttachmentsLoading] = useState(false)
  const [attachError, setAttachError] = useState('')
  const [attaching, setAttaching] = useState(false)
  const [projectPrompts, setProjectPrompts] = useState<SavedPrompt[]>([])
  const [promptsError, setPromptsError] = useState('')
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const expanded = projects.find((project) => project.id === expandedId) ?? null

  // Reset the edit form and file list when another project is opened. The
  // edit fields are user-owned once opened: a projects refresh (after a
  // save or an upload) must not reset them and wipe unsaved typing, so
  // this deliberately depends only on which project is open.
  useEffect(() => {
    setEditError('')
    setEditSaved(false)
    setAttachError('')
    setConfirmingDeleteId(null)
    const open = projects.find((project) => project.id === expandedId) ?? null
    if (!open) {
      setAttachments([])
      setProjectPrompts([])
      return
    }
    setPromptsError('')
    let cancelled = false
    listProjectPrompts(open.id)
      .then((loaded) => {
        if (!cancelled) setProjectPrompts(loaded)
      })
      .catch((err: unknown) => {
        if (!cancelled) setPromptsError(errorMessage(err))
      })
    setEditName(open.name)
    setEditDescription(open.description ?? '')
    setEditInstructions(open.instructions ?? '')
    setAttachmentsLoading(true)
    listProjectAttachments(open.id)
      .then((loaded) => {
        if (!cancelled) setAttachments(loaded)
      })
      .catch((err: unknown) => {
        if (!cancelled) setAttachError(errorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setAttachmentsLoading(false)
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expandedId])

  function toggleExpanded(id: string) {
    setExpandedId((current) => (current === id ? null : id))
  }

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const name = createName.trim()
    if (createBusy || name.length === 0) return
    setCreateBusy(true)
    setCreateError('')
    try {
      const description = createDescription.trim()
      await createProject({ name, ...(description ? { description } : {}) })
      setCreateName('')
      setCreateDescription('')
      setCreatingOpen(false)
      setSectionOpen(true)
      onProjectsChanged()
    } catch (err) {
      setCreateError(errorMessage(err))
    } finally {
      setCreateBusy(false)
    }
  }

  async function handleSaveEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!expanded || editBusy) return
    const name = editName.trim()
    if (name.length === 0) {
      setEditError('Name is required')
      return
    }
    setEditBusy(true)
    setEditError('')
    setEditSaved(false)
    try {
      const description = editDescription.trim()
      const instructions = editInstructions.trim()
      await updateProject(expanded.id, {
        name,
        description: description.length > 0 ? description : null,
        instructions: instructions.length > 0 ? instructions : null,
      })
      setEditSaved(true)
      onProjectsChanged()
    } catch (err) {
      setEditError(errorMessage(err))
    } finally {
      setEditBusy(false)
    }
  }

  async function handleDelete(id: string) {
    if (deleteBusy) return
    setDeleteBusy(true)
    try {
      await deleteProject(id)
      if (expandedId === id) setExpandedId(null)
      setConfirmingDeleteId(null)
      onProjectsChanged()
      onConversationsChanged()
    } catch (err) {
      setEditError(errorMessage(err))
    } finally {
      setDeleteBusy(false)
    }
  }

  async function reloadAttachments(projectId: string) {
    try {
      setAttachments(await listProjectAttachments(projectId))
    } catch (err) {
      setAttachError(errorMessage(err))
    }
  }

  async function handleFileSelected(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || !expanded || attaching) return
    setAttaching(true)
    setAttachError('')
    try {
      await uploadProjectAttachment(expanded.id, file)
      await reloadAttachments(expanded.id)
      onProjectsChanged()
    } catch (err) {
      setAttachError(errorMessage(err))
    } finally {
      setAttaching(false)
    }
  }

  async function handleDownload(attachment: ChatAttachment) {
    if (!expanded) return
    setAttachError('')
    try {
      const download = await getProjectAttachment(expanded.id, attachment.id)
      const bytes = base64ToBytes(download.dataBase64)
      const url = URL.createObjectURL(new Blob([bytes], { type: download.mimeType }))
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = download.filename
      anchor.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (err) {
      setAttachError(errorMessage(err))
    }
  }

  async function handleDeleteAttachment(attachment: ChatAttachment) {
    if (!expanded) return
    setAttachError('')
    try {
      await deleteProjectAttachment(expanded.id, attachment.id)
      await reloadAttachments(expanded.id)
      onProjectsChanged()
    } catch (err) {
      setAttachError(errorMessage(err))
    }
  }

  const projectConversations = expanded
    ? conversations.filter((conversation) => conversation.projectId === expanded.id)
    : []

  return (
    <section className="sidebar-section" aria-label="Projects">
      <div className="sidebar-section-head">
        <button
          type="button"
          className="sidebar-section-toggle"
          aria-expanded={sectionOpen}
          onClick={() => setSectionOpen((open) => !open)}
        >
          <span aria-hidden="true">{sectionOpen ? '▾' : '▸'}</span>
          <span className="sidebar-section-title">
            Projects{projects.length > 0 ? ` (${projects.length})` : ''}
          </span>
        </button>
        <button
          type="button"
          className="sidebar-filter-btn"
          aria-label="New project"
          title="Create a project with shared instructions and files"
          onClick={() => {
            setSectionOpen(true)
            setCreatingOpen((open) => !open)
          }}
        >
          {creatingOpen ? 'Close' : '+ New'}
        </button>
      </div>

      {sectionOpen ? (
      <div className="sidebar-projects-body">
      {creatingOpen ? (
      <form className="stack sidebar-project-form" onSubmit={handleCreate}>
        <div className="field">
          <label htmlFor="project-new-name">New project</label>
          <input
            id="project-new-name"
            value={createName}
            placeholder="Project name"
            onChange={(event) => setCreateName(event.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="project-new-description">Description (optional)</label>
          <input
            id="project-new-description"
            value={createDescription}
            placeholder="What is this project about?"
            onChange={(event) => setCreateDescription(event.target.value)}
          />
        </div>
        {createError ? <Banner tone="danger">{createError}</Banner> : null}
        <button type="submit" className="primary" disabled={createBusy || !createName.trim()}>
          {createBusy ? 'Creating…' : 'Create project'}
        </button>
      </form>
      ) : null}

      {projects.length === 0 ? (
        <EmptyState title="No projects yet" className="compact-empty" />
      ) : (
        <ul className="list">
          {projects.map((project) => {
            const open = project.id === expandedId
            const confirming = confirmingDeleteId === project.id
            return (
              <li key={project.id}>
                <button
                  type="button"
                  className={`list-item has-chevron${open ? ' selected' : ''}`}
                  aria-expanded={open}
                  onClick={() => toggleExpanded(project.id)}
                >
                  <span className="title">{project.name}</span>
                  <span className="meta">
                    {project.conversationCount}{' '}
                    {project.conversationCount === 1 ? 'conversation' : 'conversations'}
                    {project.attachmentCount > 0
                      ? ` · ${project.attachmentCount} ${project.attachmentCount === 1 ? 'file' : 'files'}`
                      : ''}
                  </span>
                  <span className={`row-chevron${open ? ' open' : ''}`} aria-hidden="true">
                    ›
                  </span>
                </button>
                {open && expanded ? (
                  <div className="stack sidebar-section-form">
                    <form className="stack" onSubmit={handleSaveEdit}>
                      <div className="field">
                        <label htmlFor="project-name">Name</label>
                        <input
                          id="project-name"
                          value={editName}
                          onChange={(event) => setEditName(event.target.value)}
                        />
                      </div>
                      <div className="field">
                        <label htmlFor="project-description">Description (optional)</label>
                        <input
                          id="project-description"
                          value={editDescription}
                          placeholder="What is this project about?"
                          onChange={(event) => setEditDescription(event.target.value)}
                        />
                      </div>
                      <div className="field">
                        <label htmlFor="project-instructions">
                          Custom instructions (optional)
                        </label>
                        <textarea
                          id="project-instructions"
                          value={editInstructions}
                          rows={4}
                          placeholder="Guidance applied to every conversation in this project, e.g. “Always explain changes before making them.”"
                          onChange={(event) => setEditInstructions(event.target.value)}
                        />
                        <span className="muted small">
                          Sent to the agent at the start of every run in this project.
                        </span>
                      </div>
                      {editError ? <Banner tone="danger">{editError}</Banner> : null}
                      {editSaved ? (
                        <Banner tone="ok" role="status">
                          Saved.
                        </Banner>
                      ) : null}
                      <button type="submit" className="primary" disabled={editBusy}>
                        {editBusy ? 'Saving…' : 'Save project'}
                      </button>
                    </form>

                    <div className="field">
                      <span className="muted small">Files (shared with every conversation)</span>
                      {attachmentsLoading ? (
                        <span className="muted small">Loading files…</span>
                      ) : attachments.length === 0 ? (
                        <span className="muted small">No files yet.</span>
                      ) : (
                        <ul className="list">
                          {attachments.map((attachment) => (
                            <li key={attachment.id} className="list-item">
                              <span className="title">{attachment.filename}</span>
                              <span className="meta">
                                {formatBytes(attachment.sizeBytes)} ·{' '}
                                <button
                                  type="button"
                                  className="ghost"
                                  onClick={() => void handleDownload(attachment)}
                                >
                                  Download
                                </button>{' '}
                                <button
                                  type="button"
                                  className="ghost"
                                  onClick={() => void handleDeleteAttachment(attachment)}
                                >
                                  Delete
                                </button>
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                      {attachError ? <Banner tone="danger">{attachError}</Banner> : null}
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept={ATTACHMENT_ACCEPT}
                        className="attach-input"
                        onChange={(event) => void handleFileSelected(event)}
                      />
                      <button
                        type="button"
                        className="ghost"
                        disabled={attaching}
                        onClick={() => fileInputRef.current?.click()}
                      >
                        {attaching ? 'Uploading…' : 'Attach a file'}
                      </button>
                    </div>

                    <div className="field">
                      {promptsError ? <div className="error">{promptsError}</div> : null}
                      <SavedPromptManager
                        title="Project prompts"
                        prompts={projectPrompts}
                        onCreate={async (input) => {
                          const created = await createProjectPrompt(expanded.id, {
                            name: input.name,
                            body: input.body,
                            ...(input.description ? { description: input.description } : {}),
                          })
                          setProjectPrompts((current) =>
                            [...current, created].sort((a, b) => a.name.localeCompare(b.name)),
                          )
                        }}
                        onUpdate={async (id, input) => {
                          const updated = await updateProjectPrompt(expanded.id, id, input)
                          setProjectPrompts((current) =>
                            current.map((prompt) => (prompt.id === id ? updated : prompt)),
                          )
                        }}
                        onDelete={async (id) => {
                          await deleteProjectPrompt(expanded.id, id)
                          setProjectPrompts((current) => current.filter((prompt) => prompt.id !== id))
                        }}
                      />
                    </div>

                    <div className="field">
                      <span className="muted small">Conversations</span>
                      {projectConversations.length === 0 ? (
                        <span className="muted small">
                          No conversations in this project yet — assign one from its chat header,
                          or pick this project when creating a conversation.
                        </span>
                      ) : (
                        <ul className="list">
                          {projectConversations.map((conversation) => (
                            <li key={conversation.id}>
                              <button
                                type="button"
                                className={`list-item${conversation.id === selectedConversationId ? ' selected' : ''}`}
                                onClick={() => onSelectConversation(conversation.id)}
                              >
                                <span className="title">{conversation.title}</span>
                                <span className="meta">
                                  <span className="badge">{conversation.harness}</span>
                                </span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>

                    {confirming ? (
                      <div className="stack">
                        <span className="muted small">
                          Delete this project? Its conversations are kept and become ungrouped;
                          its files and saved prompts are deleted.
                        </span>
                        <button
                          type="button"
                          className="primary"
                          disabled={deleteBusy}
                          onClick={() => void handleDelete(project.id)}
                        >
                          {deleteBusy ? 'Deleting…' : 'Confirm delete'}
                        </button>
                        <button
                          type="button"
                          className="ghost"
                          onClick={() => setConfirmingDeleteId(null)}
                        >
                          Keep project
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="ghost"
                        onClick={() => setConfirmingDeleteId(project.id)}
                      >
                        Delete project
                      </button>
                    )}
                  </div>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
      </div>
      ) : null}
    </section>
  )
}

function formatBytes(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} B`
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Base64 (standard or URL-safe) to bytes, for the download blob. */
function base64ToBytes(dataBase64: string): Uint8Array<ArrayBuffer> {
  const normalized = dataBase64.replace(/-/g, '+').replace(/_/g, '/')
  const binary = atob(normalized)
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}
