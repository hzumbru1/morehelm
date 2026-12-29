import { useEffect, useRef, useState } from 'react'
import type { ChangeEvent, DragEvent, FormEvent, ReactNode } from 'react'
import type {
  ChatAttachment,
  Conversation,
  Project,
  ProjectSearchResponse,
  SavedPrompt,
} from '@morehelm/shared'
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
  searchProjectKnowledge,
  updateProject,
  updateProjectPrompt,
  uploadProjectAttachment,
} from '../api.js'
import { SavedPromptManager } from './SavedPrompts.js'
import { ProjectSharingDialog } from './ProjectSharing.js'
import { ProjectCommandsCard } from './ProjectCommands.js'
import type { ChatStatus } from '../chat-status.js'
import { resolveProjectStatusDot } from '../ux-wave2.js'
import {
  Banner,
  Button,
  ButtonGroup,
  Dialog,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuSeparator,
  EmptyState,
  Icon,
  SectionCard,
  StatusDot,
  Tag,
} from '../ui/index.js'

/** The heading of a sidebar section, which opens and closes it. */
export function SidebarSectionToggle({
  title,
  count,
  open,
  onOpenChange,
}: {
  title: string
  count: number
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <button
      type="button"
      className="sidebar-section-toggle"
      aria-expanded={open}
      onClick={() => onOpenChange(!open)}
    >
      <span aria-hidden="true">{open ? '▾' : '▸'}</span>
      <span className="sidebar-section-title">
        {title}
        {count > 0 ? ` (${count})` : ''}
      </span>
    </button>
  )
}

interface ProjectsPanelProps {
  projects: Project[]
  chatsByProject: Map<string, Conversation[]>
  statuses?: Record<string, ChatStatus>
  renderChat: (conversation: Conversation) => ReactNode
  /** The open chat. Its project opens so the chat is in view. */
  selectedChat: Conversation | undefined
  activeProjectId: string | null
  onOpenProject: (id: string) => void
  onNewChatInProject?: (projectId: string) => void
  /** Re-fetch the project list (after create, rename, or delete). */
  onProjectsChanged: () => void
  /** Called after deleting a project so chats refresh and any open project pane closes. */
  onProjectDeleted?: (projectId: string) => void
}

export function ProjectsPanel({
  projects,
  chatsByProject,
  statuses = {},
  renderChat,
  selectedChat,
  activeProjectId,
  onOpenProject,
  onNewChatInProject,
  onProjectsChanged,
  onProjectDeleted,
}: ProjectsPanelProps) {
  // Until someone opens or closes it, the section is open when there are projects.
  const [sectionChoice, setSectionOpen] = useState<boolean | null>(null)
  const sectionOpen = sectionChoice ?? projects.length > 0
  const [openProjects, setOpenProjects] = useState<Record<string, boolean>>({})
  // Remembered so a project the person closed stays closed while its chat is open.
  const revealed = useRef('')
  const selectedChatId = selectedChat?.id
  const selectedChatProjectId = selectedChat?.projectId
  useEffect(() => {
    if (!selectedChatId) return
    const key = `${selectedChatId} ${selectedChatProjectId ?? ''}`
    if (revealed.current === key) return
    revealed.current = key
    if (!selectedChatProjectId) return
    setSectionOpen(true)
    setOpenProjects((current) => ({ ...current, [selectedChatProjectId]: true }))
  }, [selectedChatId, selectedChatProjectId])
  const [creatingOpen, setCreatingOpen] = useState(false)
  const [createName, setCreateName] = useState('')
  const [createDescription, setCreateDescription] = useState('')
  const [createBusy, setCreateBusy] = useState(false)
  const [createError, setCreateError] = useState('')
  const [renameTarget, setRenameTarget] = useState<Project | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<Project | null>(null)
  const [actionBusy, setActionBusy] = useState(false)
  const [actionError, setActionError] = useState('')

  async function handleSaveProjectRename() {
    if (!renameTarget || actionBusy) return
    const trimmed = renameDraft.trim()
    if (!trimmed) {
      setActionError('Project name cannot be empty')
      return
    }
    setActionBusy(true)
    setActionError('')
    try {
      await updateProject(renameTarget.id, { name: trimmed })
      setRenameTarget(null)
      onProjectsChanged()
    } catch (err) {
      setActionError(errorMessage(err))
    } finally {
      setActionBusy(false)
    }
  }

  async function handleConfirmProjectDelete() {
    if (!deleteTarget || actionBusy) return
    setActionBusy(true)
    setActionError('')
    try {
      const deletedId = deleteTarget.id
      await deleteProject(deletedId)
      setDeleteTarget(null)
      onProjectsChanged()
      onProjectDeleted?.(deletedId)
    } catch (err) {
      setActionError(errorMessage(err))
    } finally {
      setActionBusy(false)
    }
  }

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const name = createName.trim()
    if (createBusy || name.length === 0) return
    setCreateBusy(true)
    setCreateError('')
    try {
      const description = createDescription.trim()
      const created = await createProject({ name, ...(description ? { description } : {}) })
      setCreateName('')
      setCreateDescription('')
      setCreatingOpen(false)
      setSectionOpen(true)
      onProjectsChanged()
      onOpenProject(created.id)
    } catch (err) {
      setCreateError(errorMessage(err))
    } finally {
      setCreateBusy(false)
    }
  }

  return (
    <section className="sidebar-section" aria-label="Projects">
      <div className="sidebar-section-head">
        <SidebarSectionToggle
          title="Projects"
          count={projects.length}
          open={sectionOpen}
          onOpenChange={setSectionOpen}
        />
        <button
          type="button"
          className="sidebar-filter-btn"
          aria-label="New project"
          title="Create a project with its own files and custom instructions"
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
                {createBusy ? 'Creating…' : 'Create & add files'}
              </button>
            </form>
          ) : null}

          {projects.length === 0 ? (
            <EmptyState
              title="No projects yet"
              description="Group chats with their own files and custom instructions. A new project is private until you share it."
              className="compact-empty"
            />
          ) : (
            <ul className="sidebar-conv-list">
              {projects.map((project) => {
                const chats = chatsByProject.get(project.id) ?? []
                const open = openProjects[project.id] ?? false
                const rollupDot = !open ? resolveProjectStatusDot(chats, statuses) : null
                return (
                  <li key={project.id}>
                    <div className="sidebar-conv-row sidebar-project-row">
                      <button
                        type="button"
                        className={
                          project.id === activeProjectId
                            ? 'sidebar-conv-btn selected'
                            : 'sidebar-conv-btn'
                        }
                        aria-expanded={open}
                        onClick={() =>
                          setOpenProjects((current) => ({ ...current, [project.id]: !open }))
                        }
                      >
                        <span className="sidebar-conv-top">
                          <span className="sidebar-project-caret" aria-hidden="true">
                            {open ? '▾' : '▸'}
                          </span>
                          <Icon name="folder" size={13} className="sidebar-project-icon" />
                          <span className="sidebar-conv-title">{project.name}</span>
                          {rollupDot ? (
                            <StatusDot
                              state={rollupDot}
                              size="sm"
                              ariaLabel={`Activity in ${project.name}`}
                              className="sidebar-project-dot"
                            />
                          ) : null}
                        </span>
                        <span className="sidebar-conv-sub sidebar-project-sub">
                          {chats.length} {chats.length === 1 ? 'chat' : 'chats'} ·{' '}
                          {project.attachmentCount}{' '}
                          {project.attachmentCount === 1 ? 'file' : 'files'} · {project.shared ? 'Shared' : 'Private'}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="sidebar-filter-btn"
                        aria-label={`Open project ${project.name}`}
                        title="Open the project page"
                        onClick={() => onOpenProject(project.id)}
                      >
                        Open
                      </button>
                      <DropdownMenu
                        align="end"
                        side="bottom"
                        ariaLabel={`Actions for project ${project.name}`}
                        trigger={
                          <button
                            type="button"
                            className="sidebar-project-more"
                            aria-label={`Actions for project ${project.name}`}
                            title="Project actions"
                          >
                            ⋯
                          </button>
                        }
                      >
                        <DropdownMenuItem onSelect={() => onOpenProject(project.id)}>
                          Open project
                        </DropdownMenuItem>
                        {onNewChatInProject ? (
                          <DropdownMenuItem onSelect={() => onNewChatInProject(project.id)}>
                            New chat in project
                          </DropdownMenuItem>
                        ) : null}
                        {project.access !== 'use' ? (
                          <DropdownMenuItem
                            disabled={actionBusy}
                            onSelect={() => {
                              setActionError('')
                              setRenameDraft(project.name)
                              setRenameTarget(project)
                            }}
                          >
                            Rename…
                          </DropdownMenuItem>
                        ) : null}
                        {project.access === 'manage' ? (
                          <>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              danger
                              disabled={actionBusy}
                              onSelect={() => {
                                setActionError('')
                                setDeleteTarget(project)
                              }}
                            >
                              <Icon name="trash" size={14} />
                              Delete project…
                            </DropdownMenuItem>
                          </>
                        ) : null}
                      </DropdownMenu>
                    </div>
                    {!open ? null : chats.length > 0 ? (
                      <ul
                        className="sidebar-conv-list sidebar-project-chats"
                        aria-label={`Chats in ${project.name}`}
                      >
                        {chats.map(renderChat)}
                      </ul>
                    ) : (
                      <p className="muted small sidebar-empty-note sidebar-project-chats">
                        No chats yet. Choose Open to start one.
                      </p>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      ) : null}

      <Dialog
        open={renameTarget !== null}
        onOpenChange={(open) => {
          if (!open && !actionBusy) {
            setRenameTarget(null)
            setActionError('')
          }
        }}
        title="Rename project"
        ariaLabel="Rename project"
        size="sm"
        footer={
          renameTarget ? (
            <>
              <Button
                variant="ghost"
                disabled={actionBusy}
                onClick={() => {
                  setRenameTarget(null)
                  setActionError('')
                }}
              >
                Cancel
              </Button>
              <Button
                variant="primary"
                disabled={actionBusy || !renameDraft.trim()}
                onClick={() => void handleSaveProjectRename()}
              >
                {actionBusy ? 'Saving…' : 'Save'}
              </Button>
            </>
          ) : null
        }
      >
        {actionError ? <Banner tone="danger">{actionError}</Banner> : null}
        <form
          onSubmit={(event) => {
            event.preventDefault()
            void handleSaveProjectRename()
          }}
        >
          <div className="field">
            <label htmlFor="project-rename-input">Name</label>
            <input
              id="project-rename-input"
              type="text"
              maxLength={120}
              value={renameDraft}
              onChange={(event) => setRenameDraft(event.target.value)}
              autoFocus
            />
          </div>
        </form>
      </Dialog>

      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !actionBusy) {
            setDeleteTarget(null)
            setActionError('')
          }
        }}
        title={deleteTarget ? `Delete “${deleteTarget.name}”?` : 'Delete project'}
        ariaLabel="Confirm project deletion"
        size="sm"
        footer={
          deleteTarget ? (
            <>
              <Button
                variant="ghost"
                disabled={actionBusy}
                onClick={() => {
                  setDeleteTarget(null)
                  setActionError('')
                }}
              >
                Cancel
              </Button>
              <Button
                variant="danger"
                disabled={actionBusy}
                onClick={() => void handleConfirmProjectDelete()}
              >
                {actionBusy ? 'Deleting…' : 'Delete project'}
              </Button>
            </>
          ) : null
        }
      >
        {actionError ? <Banner tone="danger">{actionError}</Banner> : null}
        <p className="small chat-dialog-copy">
          Chats inside this project stay in your Chats list; project files will be removed.
        </p>
      </Dialog>
    </section>
  )
}

function accessLabel(project: Project): string {
  if (project.access !== 'manage') return 'Shared with you'
  return project.shared ? 'Shared' : 'Private'
}

export interface ProjectWorkspaceProps {
  project: Project
  conversations: Conversation[]
  selectedConversationId: string | null
  onSelectConversation: (id: string) => void
  onStartNewChatInProject: (projectId: string) => void
  onProjectsChanged: () => void
  onConversationsChanged: () => void
  onClose: () => void
}

/**
 * Full main-pane Project workspace: shared knowledge files (drag & drop +
 * multi-file upload), custom instructions, project prompts, and all chats in
 * the project.
 */
export function ProjectWorkspace({
  project,
  conversations,
  selectedConversationId,
  onSelectConversation,
  onStartNewChatInProject,
  onProjectsChanged,
  onConversationsChanged,
  onClose,
}: ProjectWorkspaceProps) {
  const canEdit = project.access !== 'use'
  const canManage = project.access === 'manage'
  const [sharingOpen, setSharingOpen] = useState(false)
  const [editName, setEditName] = useState(project.name)
  const [editDescription, setEditDescription] = useState(project.description ?? '')
  const [editInstructions, setEditInstructions] = useState(project.instructions ?? '')
  const [editBusy, setEditBusy] = useState(false)
  const [editError, setEditError] = useState('')
  const [editSaved, setEditSaved] = useState(false)
  const [attachments, setAttachments] = useState<ChatAttachment[]>([])
  const [attachmentsLoading, setAttachmentsLoading] = useState(true)
  const [attachError, setAttachError] = useState('')
  const [attaching, setAttaching] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [projectPrompts, setProjectPrompts] = useState<SavedPrompt[]>([])
  const [promptsError, setPromptsError] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchBusy, setSearchBusy] = useState(false)
  const [searchError, setSearchError] = useState('')
  const [searchResult, setSearchResult] = useState<ProjectSearchResponse | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    setEditName(project.name)
    setEditDescription(project.description ?? '')
    setEditInstructions(project.instructions ?? '')
    setEditError('')
    setEditSaved(false)
    setAttachError('')
    setPromptsError('')
    setConfirmDelete(false)
    setSearchQuery('')
    setSearchError('')
    setSearchResult(null)
    setAttachmentsLoading(true)
    let cancelled = false
    Promise.all([
      listProjectAttachments(project.id),
      listProjectPrompts(project.id),
    ])
      .then(([loadedFiles, loadedPrompts]) => {
        if (cancelled) return
        setAttachments(loadedFiles)
        setProjectPrompts(loadedPrompts)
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
    // Only reset draft inputs when switching to another project id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id])

  const projectConversations = conversations.filter(
    (conversation) => conversation.projectId === project.id,
  )

  async function handleSaveEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!canEdit || editBusy) return
    const name = editName.trim()
    if (!name) {
      setEditError('Name is required')
      return
    }
    setEditBusy(true)
    setEditError('')
    setEditSaved(false)
    try {
      const description = editDescription.trim()
      const instructions = editInstructions.trim()
      await updateProject(project.id, {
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

  async function uploadFiles(fileList: FileList | File[] | null) {
    if (!canEdit || !fileList || fileList.length === 0 || attaching) return
    setAttaching(true)
    setAttachError('')
    const failures: string[] = []
    try {
      for (const file of Array.from(fileList)) {
        try {
          await uploadProjectAttachment(project.id, file)
        } catch (err) {
          failures.push(`${file.name}: ${errorMessage(err)}`)
        }
      }
      setAttachments(await listProjectAttachments(project.id))
      onProjectsChanged()
      if (failures.length > 0) setAttachError(failures.join('; '))
    } catch (err) {
      setAttachError(errorMessage(err))
    } finally {
      setAttaching(false)
    }
  }

  async function handleFileInputChange(event: ChangeEvent<HTMLInputElement>) {
    const files = event.target.files
    event.target.value = ''
    await uploadFiles(files)
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    setDragOver(false)
    if (!canEdit) return
    void uploadFiles(event.dataTransfer?.files ?? null)
  }

  async function handleDownload(attachment: ChatAttachment) {
    setAttachError('')
    try {
      const download = await getProjectAttachment(project.id, attachment.id)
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
    if (!canEdit) return
    setAttachError('')
    try {
      await deleteProjectAttachment(project.id, attachment.id)
      setSearchResult(null)
      setAttachments(await listProjectAttachments(project.id))
      onProjectsChanged()
    } catch (err) {
      setAttachError(errorMessage(err))
    }
  }

  async function handleDeleteProject() {
    if (!canManage || deleteBusy) return
    setDeleteBusy(true)
    try {
      await deleteProject(project.id)
      onProjectsChanged()
      onConversationsChanged()
      onClose()
    } catch (err) {
      setEditError(errorMessage(err))
      setDeleteBusy(false)
    }
  }

  async function handleSearchKnowledge(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const query = searchQuery.trim()
    if (!query || searchBusy) return
    setSearchBusy(true)
    setSearchError('')
    try {
      const response = await searchProjectKnowledge(project.id, query, 10)
      setSearchResult(response)
      // Refresh attachment list in case lazy-indexing populated legacy files' chunk counts.
      setAttachments(await listProjectAttachments(project.id))
    } catch (err) {
      setSearchError(errorMessage(err))
    } finally {
      setSearchBusy(false)
    }
  }

  const totalIndexedChunks = attachments.reduce(
    (sum, item) => sum + (item.chunkCount ?? 0),
    0,
  )

  return (
    <section className="drawer project-workspace" aria-label={`Project: ${project.name}`}>
      <div className="drawer-header view-header">
        <div className="project-workspace-title">
          <span className="settings-item-title-row">
            <strong>{project.name}</strong>
            <Tag tone="neutral">{accessLabel(project)}</Tag>
          </span>
          <span className="muted small">
            {project.description || 'Knowledge files, custom instructions, and project chats'}
          </span>
        </div>
        <ButtonGroup>
          <button
            type="button"
            className="primary"
            onClick={() => onStartNewChatInProject(project.id)}
          >
            + New chat in project
          </button>
          {canManage ? <Button onClick={() => setSharingOpen(true)}>Share</Button> : null}
          <button type="button" className="ghost" onClick={onClose}>
            Close
          </button>
        </ButtonGroup>
      </div>
      {sharingOpen ? (
        <ProjectSharingDialog
          project={project}
          onClose={() => setSharingOpen(false)}
          onSaved={onProjectsChanged}
        />
      ) : null}

      <div className="project-workspace-body">
        <div className="project-workspace-grid">
          <div className="project-workspace-main">
            <SectionCard
              title={`Project files (${attachments.length}/50)`}
              description="Files attached here are automatically indexed into searchable passages across all 50 files and cited inline during project conversations (DOCX, XLSX, PPTX, PDF, CSV, TSV, JSON, MD, TXT, and images up to 5 MB each)."
              actions={
                canEdit ? (
                  <>
                    <input
                      ref={fileInputRef}
                      type="file"
                      multiple
                      accept={ATTACHMENT_ACCEPT}
                      className="attach-input"
                      onChange={(event) => void handleFileInputChange(event)}
                    />
                    <button
                      type="button"
                      className="primary small"
                      disabled={attaching}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      {attaching ? 'Uploading…' : 'Upload files'}
                    </button>
                  </>
                ) : (
                  <Tag tone="neutral">Read only</Tag>
                )
              }
            >
              {attachError ? <Banner tone="danger">{attachError}</Banner> : null}
              {canEdit ? (
                <div
                  className={`project-dropzone${dragOver ? ' drag-over' : ''}`}
                  onDragOver={(e) => {
                    e.preventDefault()
                    if (!dragOver) setDragOver(true)
                  }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={handleDrop}
                  onClick={() => fileInputRef.current?.click()}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      fileInputRef.current?.click()
                    }
                  }}
                >
                  <strong>Drop files here or click to upload</strong>
                  <span className="muted small">
                    DOCX, XLSX, PPTX, PDF, CSV, TSV, JSON, Markdown, plain text, and images (up to 5 MB each)
                  </span>
                </div>
              ) : null}

              {attachmentsLoading ? (
                <p className="muted small">Loading project files…</p>
              ) : attachments.length === 0 ? (
                <EmptyState
                  title="No project files yet"
                  description="Add Word docs, spreadsheets, slide decks, PDFs, or text files so every conversation in this project can search and cite them automatically."
                  className="compact-empty"
                />
              ) : (
                <ul className="list settings-list-flush">
                  {attachments.map((attachment) => {
                    const chunks = attachment.chunkCount ?? 0
                    const isImage = attachment.mimeType.startsWith('image/')
                    return (
                      <li key={attachment.id} className="settings-item-row">
                        <div className="settings-item-main">
                          <div className="settings-item-title-row">
                            <strong>{attachment.filename}</strong>
                            {chunks > 0 ? (
                              <Tag tone="ok">
                                {chunks} {chunks === 1 ? 'chunk' : 'chunks'}
                              </Tag>
                            ) : isImage ? (
                              <Tag tone="accent">Image context</Tag>
                            ) : (
                              <Tag tone="neutral">Stored</Tag>
                            )}
                          </div>
                          <span className="muted small" title={attachment.mimeType}>
                            {formatBytes(attachment.sizeBytes)} · {formatAttachmentMimeLabel(attachment.mimeType)}
                          </span>
                        </div>
                        <ButtonGroup>
                          <button
                            type="button"
                            className="ghost small"
                            onClick={() => void handleDownload(attachment)}
                          >
                            Download
                          </button>
                          {canEdit ? (
                            <button
                              type="button"
                              className="ghost danger small"
                              onClick={() => void handleDeleteAttachment(attachment)}
                            >
                              Remove
                            </button>
                          ) : null}
                        </ButtonGroup>
                      </li>
                    )
                  })}
                </ul>
              )}
            </SectionCard>

            <SectionCard
              title="Search project knowledge"
              description={
                totalIndexedChunks > 0
                  ? `Search ${totalIndexedChunks} indexed ${totalIndexedChunks === 1 ? 'passage' : 'passages'} across all project files with location citations.`
                  : 'Test hybrid full-text retrieval and citations across every document uploaded to this project.'
              }
              actions={
                totalIndexedChunks > 0 ? (
                  <Tag tone="ok">
                    {totalIndexedChunks} {totalIndexedChunks === 1 ? 'chunk indexed' : 'chunks indexed'}
                  </Tag>
                ) : undefined
              }
            >
              <form className="project-search-form" onSubmit={(e) => void handleSearchKnowledge(e)}>
                <input
                  type="search"
                  className="project-search-input"
                  aria-label="Search project knowledge"
                  value={searchQuery}
                  placeholder="Search across all project docs, sheets, slides, and PDFs…"
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
                <ButtonGroup>
                  <button
                    type="submit"
                    className="primary small"
                    disabled={searchBusy || !searchQuery.trim()}
                  >
                    {searchBusy ? 'Searching…' : 'Search'}
                  </button>
                  {searchResult || searchQuery ? (
                    <button
                      type="button"
                      className="ghost small"
                      onClick={() => {
                        setSearchQuery('')
                        setSearchError('')
                        setSearchResult(null)
                      }}
                    >
                      Clear
                    </button>
                  ) : null}
                </ButtonGroup>
              </form>
              {searchError ? <Banner tone="danger">{searchError}</Banner> : null}
              {searchResult ? (
                <div className="stack">
                  <div className="project-search-meta">
                    <span className="muted small">
                      {searchResult.results.length}{' '}
                      {searchResult.results.length === 1 ? 'matching passage' : 'matching passages'}{' '}
                      across {searchResult.totalIndexedFiles}{' '}
                      {searchResult.totalIndexedFiles === 1 ? 'indexed file' : 'indexed files'} (
                      {searchResult.totalChunks} total chunks)
                    </span>
                  </div>
                  {searchResult.results.length === 0 ? (
                    <EmptyState
                      title="No matching passages"
                      description="Try different keywords or upload additional reference files to this project."
                      className="compact-empty"
                    />
                  ) : (
                    <ul className="project-search-results">
                      {searchResult.results.map((hit) => (
                        <li key={hit.id} className="project-search-hit">
                          <div className="project-search-hit-head">
                            <Tag tone="ok">{hit.citation}</Tag>
                            <span className="muted small">~{hit.tokenEstimate} tokens</span>
                          </div>
                          <p className="project-search-excerpt">{hit.excerpt}</p>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ) : null}
            </SectionCard>

            <SectionCard
              title={`Conversations (${projectConversations.length})`}
              description="Every chat in this project uses its files, custom instructions, and project prompts."
            >
              {projectConversations.length === 0 ? (
                <EmptyState
                  title="No conversations in this project yet"
                  description="Start a new chat in this project or assign an existing chat from its header menu."
                  className="compact-empty"
                />
              ) : (
                <ul className="list settings-list-flush">
                  {projectConversations.map((conversation) => (
                    <li key={conversation.id}>
                      <button
                        type="button"
                        className={`list-item${conversation.id === selectedConversationId ? ' selected' : ''}`}
                        onClick={() => onSelectConversation(conversation.id)}
                      >
                        <span className="title">{conversation.title}</span>
                        <span className="meta">
                          <Tag tone="neutral">{conversation.harness}</Tag>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </SectionCard>
          </div>

          <div className="project-workspace-side">
            <SectionCard
              title="Custom instructions & details"
              description="Sent to the agent at the start of every run in this project."
            >
              <form className="stack" onSubmit={handleSaveEdit}>
                <div className="field">
                  <label htmlFor="project-ws-name">Name</label>
                  <input
                    id="project-ws-name"
                    value={editName}
                    disabled={!canEdit}
                    onChange={(event) => setEditName(event.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="project-ws-description">Description</label>
                  <input
                    id="project-ws-description"
                    value={editDescription}
                    disabled={!canEdit}
                    placeholder="What is this project about?"
                    onChange={(event) => setEditDescription(event.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="project-ws-instructions">Custom instructions</label>
                  <textarea
                    id="project-ws-instructions"
                    value={editInstructions}
                    disabled={!canEdit}
                    rows={6}
                    placeholder="Guidance applied to every conversation in this project, e.g. “Cite sources from the attached specs and keep answers concise.”"
                    onChange={(event) => setEditInstructions(event.target.value)}
                  />
                </div>
                {editError ? <Banner tone="danger">{editError}</Banner> : null}
                {editSaved ? (
                  <Banner tone="ok" role="status">
                    Saved.
                  </Banner>
                ) : null}
                {canEdit ? (
                  <ButtonGroup>
                    <button type="submit" className="primary" disabled={editBusy}>
                      {editBusy ? 'Saving…' : 'Save project'}
                    </button>
                    {!canManage ? null : confirmDelete ? (
                      <>
                        <button
                          type="button"
                          className="danger"
                          disabled={deleteBusy}
                          onClick={() => void handleDeleteProject()}
                        >
                          {deleteBusy ? 'Deleting…' : 'Confirm delete'}
                        </button>
                        <button
                          type="button"
                          className="ghost"
                          onClick={() => setConfirmDelete(false)}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="ghost danger"
                        onClick={() => setConfirmDelete(true)}
                      >
                        Delete project
                      </button>
                    )}
                  </ButtonGroup>
                ) : null}
              </form>
            </SectionCard>

            <ProjectCommandsCard project={project} onSaved={onProjectsChanged} />

            <SectionCard title="Project prompts" description="Reusable /slash prompts scoped to this project.">
              {promptsError ? <Banner tone="danger">{promptsError}</Banner> : null}
              <SavedPromptManager
                title="Project prompts"
                prompts={projectPrompts}
                readOnly={!canEdit}
                onCreate={async (input) => {
                  const created = await createProjectPrompt(project.id, {
                    name: input.name,
                    body: input.body,
                    ...(input.description ? { description: input.description } : {}),
                  })
                  setProjectPrompts((current) =>
                    [...current, created].sort((a, b) => a.name.localeCompare(b.name)),
                  )
                }}
                onUpdate={async (id, input) => {
                  const updated = await updateProjectPrompt(project.id, id, input)
                  setProjectPrompts((current) =>
                    current.map((prompt) => (prompt.id === id ? updated : prompt)),
                  )
                }}
                onDelete={async (id) => {
                  await deleteProjectPrompt(project.id, id)
                  setProjectPrompts((current) => current.filter((prompt) => prompt.id !== id))
                }}
              />
            </SectionCard>
          </div>
        </div>
      </div>
    </section>
  )
}

function formatBytes(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} B`
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatAttachmentMimeLabel(mimeType: string): string {
  switch (mimeType) {
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
      return 'Word (.docx)'
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
      return 'Excel (.xlsx)'
    case 'application/vnd.openxmlformats-officedocument.presentationml.presentation':
      return 'PowerPoint (.pptx)'
    case 'application/pdf':
      return 'PDF'
    case 'text/csv':
      return 'CSV'
    case 'text/tab-separated-values':
      return 'TSV'
    case 'application/json':
      return 'JSON'
    case 'text/markdown':
      return 'Markdown'
    case 'text/plain':
      return 'Plain text'
    default:
      return mimeType
  }
}

/** Base64 (standard or URL-safe) to bytes, for the download blob. */
function base64ToBytes(dataBase64: string): Uint8Array<ArrayBuffer> {
  const normalized = dataBase64.replace(/-/g, '+').replace(/_/g, '/')
  const binary = atob(normalized)
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}
