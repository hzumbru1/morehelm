import { useEffect, useMemo, useRef, useState } from 'react'
import type { ClipboardEvent, DragEvent, FormEvent, KeyboardEvent } from 'react'
import type {
  AtMentionItem,
  BrowserBridgeStatus,
  Device,
  DeviceProviders,
  HarnessId,
  McpServer,
  OrgPlugin,
  OrgSkill,
  Project,
  SavedPrompt,
  SlashCompletionItem,
} from '@overseeker/shared'
import {
  filterAtMentions,
  filterSlashCompletions,
  firstPromptPlaceholder,
  modelFactsLine,
  modelOptionSuffix,
  slashCommandQuery,
} from '@overseeker/shared'
import {
  ATTACHMENT_ACCEPT,
  consumePendingScreenshot,
  createAssistant,
  errorMessage,
  getBrowserBridgeStatus,
  getDeviceProviders,
  listAssistants,
  listMcpServers,
  listOrgPlugins,
  listOrgSkills,
  listProjectPrompts,
  listUserPrompts,
} from '../api.js'
import type { SavedAssistant } from '../api.js'
import { DictationButton } from './DictationButton.js'
import { FolderPickerModal } from './FolderPickerModal.js'
import {
  Banner,
  Button,
  Dialog,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuSeparator,
  Popover,
  Tag,
  Tooltip,
} from '../ui/index.js'
import { modelListNote } from '../chat-behavior.js'

export interface StartChatPayload {
  deviceId: string
  harness: HarnessId
  model?: string
  cwd?: string
  projectId?: string
  planMode?: boolean
  computerUse?: boolean
  browserBridge?: boolean
  ephemeral?: boolean
  prompt: string
  files: File[]
}

export interface NewChatCanvasProps {
  devices: Device[]
  selectedDeviceId: string | null
  onSelectDevice: (deviceId: string) => void
  projects: Project[]
  orgName: string
  canManageDevices: boolean
  onOpenDevices: () => void
  onOpenHelp: () => void
  onOpenFirstRunWizard?: () => void
  /** Preselect a model handed off by the first-run setup wizard. */
  initialModel?: string | null
  onInitialModelConsumed?: () => void
  /** Incremented after setup wizard completes so provider models refresh cleanly. */
  providersRefreshKey?: number
  onStartChat: (payload: StartChatPayload) => Promise<void>
  sidebarCollapsed?: boolean
  onOpenSidebar?: () => void
  pendingScreenshotId?: string | null
  onPendingScreenshotConsumed?: () => void
  /** Pre-arm temporary chat mode when opened from a temporary-chat shortcut. */
  initialEphemeral?: boolean
  /** Pre-select a project when opened from a Project workspace's "New chat in project" button. */
  initialProjectId?: string | null
}

type RunMode = 'standard' | 'plan' | 'computer_use'

export function NewChatCanvas({
  devices,
  selectedDeviceId,
  onSelectDevice,
  projects,
  orgName,
  canManageDevices,
  onOpenDevices,
  onOpenHelp,
  onOpenFirstRunWizard,
  initialModel = null,
  onInitialModelConsumed,
  providersRefreshKey = 0,
  onStartChat,
  sidebarCollapsed = false,
  onOpenSidebar,
  pendingScreenshotId = null,
  onPendingScreenshotConsumed,
  initialEphemeral = false,
  initialProjectId = null,
}: NewChatCanvasProps) {
  const activeDevice =
    devices.find((device) => device.id === selectedDeviceId) ?? devices[0] ?? null
  const [input, setInput] = useState('')
  const [model, setModel] = useState('')
  const [cwd, setCwd] = useState('')
  const [projectId, setProjectId] = useState(initialProjectId ?? '')
  const [mode, setMode] = useState<RunMode>('standard')
  const [browserBridge, setBrowserBridge] = useState(false)
  const [browserBridgeStatus, setBrowserBridgeStatus] = useState<BrowserBridgeStatus | null>(null)
  const [ephemeral, setEphemeral] = useState(initialEphemeral)
  const [files, setFiles] = useState<File[]>([])
  const [providers, setProviders] = useState<DeviceProviders | null>(null)
  const [modelsLoading, setModelsLoading] = useState(false)
  const [modelsError, setModelsError] = useState('')
  const [devicePopoverOpen, setDevicePopoverOpen] = useState(false)
  const [folderPickerOpen, setFolderPickerOpen] = useState(false)
  const [projectDialogOpen, setProjectDialogOpen] = useState(false)
  const [assistantDialogOpen, setAssistantDialogOpen] = useState(false)
  const [assistants, setAssistants] = useState<SavedAssistant[]>([])
  const [assistantsLoading, setAssistantsLoading] = useState(false)
  const [assistantsError, setAssistantsError] = useState('')
  const [assistantCreateOpen, setAssistantCreateOpen] = useState(false)
  const [newAssistantName, setNewAssistantName] = useState('')
  const [newAssistantInstructions, setNewAssistantInstructions] = useState('')
  const [creatingAssistant, setCreatingAssistant] = useState(false)
  const [createAssistantError, setCreateAssistantError] = useState('')
  const [savedPrompts, setSavedPrompts] = useState<SavedPrompt[]>([])
  const [orgSkills, setOrgSkills] = useState<OrgSkill[]>([])
  const [orgPlugins, setOrgPlugins] = useState<OrgPlugin[]>([])
  const [orgMcps, setOrgMcps] = useState<McpServer[]>([])
  const [slashIndex, setSlashIndex] = useState(0)
  const [atIndex, setAtIndex] = useState(0)
  const [dragOver, setDragOver] = useState(false)
  const [attaching, setAttaching] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const consumedScreenshotRef = useRef<string | null>(null)

  useEffect(() => {
    setEphemeral(initialEphemeral)
    if (initialEphemeral) setBrowserBridge(false)
  }, [initialEphemeral])

  // Check whether the user has paired the Chrome extension so the composer can
  // offer the "My Chrome" toggle without adding noise for unpaired users.
  useEffect(() => {
    let active = true
    getBrowserBridgeStatus()
      .then((loaded) => {
        if (active) setBrowserBridgeStatus(loaded)
      })
      .catch(() => {
        if (active) setBrowserBridgeStatus(null)
      })
    return () => {
      active = false
    }
  }, [])

  // Auto-size textarea smoothly up to 180px.
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`
  }, [input])

  const prevDeviceIdRef = useRef<string | null>(activeDevice?.id ?? null)

  // Load models for the selected computer.
  useEffect(() => {
    if (!activeDevice) {
      setProviders(null)
      setModelsError('')
      setModelsLoading(false)
      prevDeviceIdRef.current = null
      return
    }
    let cancelled = false
    const deviceChanged = prevDeviceIdRef.current !== activeDevice.id
    prevDeviceIdRef.current = activeDevice.id
    setModelsLoading(true)
    setModelsError('')
    if (deviceChanged) {
      setModel(initialModel ?? '')
      setCwd('')
    }
    if (activeDevice.kind !== 'open-terminal' && mode === 'computer_use') {
      setMode('standard')
    }
    getDeviceProviders(activeDevice.id)
      .then((loaded) => {
        if (!cancelled) setProviders(loaded)
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setProviders(null)
          setModelsError(errorMessage(err))
        }
      })
      .finally(() => {
        if (!cancelled) setModelsLoading(false)
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeDevice?.id, providersRefreshKey])

  useEffect(() => {
    if (!initialModel) return
    setModel(initialModel)
    onInitialModelConsumed?.()
  }, [initialModel, onInitialModelConsumed])

  // Load saved prompts, org skills, plugins, and MCP servers for `/` and `@` autocomplete.
  useEffect(() => {
    let active = true
    Promise.all([
      listUserPrompts().catch(() => [] as SavedPrompt[]),
      projectId ? listProjectPrompts(projectId).catch(() => [] as SavedPrompt[]) : Promise.resolve([] as SavedPrompt[]),
    ]).then(([userPrompts, projectPrompts]) => {
      if (active) setSavedPrompts([...projectPrompts, ...userPrompts])
    })
    Promise.all([
      listOrgSkills().catch(() => [] as OrgSkill[]),
      listOrgPlugins().catch(() => [] as OrgPlugin[]),
      listMcpServers().catch(() => [] as McpServer[]),
    ]).then(([loadedSkills, loadedPlugins, loadedMcps]) => {
      if (!active) return
      setOrgSkills(loadedSkills.filter((skill) => skill.enabled))
      setOrgPlugins(loadedPlugins.filter((plugin) => plugin.enabled))
      setOrgMcps(loadedMcps.filter((mcp) => mcp.enabled))
    })
    return () => {
      active = false
    }
  }, [projectId])

  // Consume desktop screenshot handoff directly into queued files on New Chat.
  useEffect(() => {
    if (!pendingScreenshotId) return
    if (consumedScreenshotRef.current === pendingScreenshotId) return
    consumedScreenshotRef.current = pendingScreenshotId
    let cancelled = false
    setAttaching(true)
    consumePendingScreenshot(pendingScreenshotId)
      .then((file) => {
        if (!cancelled) {
          setFiles((current) => [...current, file])
          textareaRef.current?.focus()
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setAttaching(false)
        onPendingScreenshotConsumed?.()
      })
    return () => {
      cancelled = true
    }
  }, [pendingScreenshotId, onPendingScreenshotConsumed])

  const slashQuery = useMemo(() => slashCommandQuery(input), [input])
  const slashMatches = useMemo<SlashCompletionItem[]>(
    () =>
      slashQuery !== null
        ? filterSlashCompletions(slashQuery, {
            prompts: savedPrompts,
            skills: orgSkills,
            plugins: orgPlugins,
          })
        : [],
    [savedPrompts, orgSkills, orgPlugins, slashQuery],
  )
  const slashOpen = slashMatches.length > 0 && !busy

  const atQuery = useMemo(() => {
    const match = /(?:^|\s)@([a-z0-9_-]*)$/i.exec(input)
    return match ? match[1]!.toLowerCase() : null
  }, [input])
  const atMatches = useMemo<AtMentionItem[]>(() => {
    if (atQuery === null || slashOpen) return []
    return filterAtMentions(atQuery, {
      skills: orgSkills,
      plugins: orgPlugins,
      mcps: orgMcps,
    })
  }, [orgSkills, orgPlugins, orgMcps, atQuery, slashOpen])
  const atOpen = atMatches.length > 0 && !busy

  const modelNote = activeDevice ? modelListNote(activeDevice.name, providers) : null
  const chosenModel = useMemo(() => {
    const target = model || providers?.defaultModel
    if (!target) return null
    return (
      (providers?.providers ?? [])
        .flatMap((provider) => provider.models)
        .find((candidate) => candidate.id === target) ?? null
    )
  }, [model, providers])

  const selectedProject = projects.find((project) => project.id === projectId) ?? null
  const canPickFolder =
    activeDevice !== null && (activeDevice.kind === 'open-terminal' || activeDevice.kind === 'local')

  function handleQueueFiles(fileList: FileList | File[] | null) {
    if (!fileList || fileList.length === 0) return
    const next = Array.from(fileList)
    setFiles((current) => [...current, ...next])
    setError('')
    textareaRef.current?.focus()
  }

  function handleRemoveFile(index: number) {
    setFiles((current) => current.filter((_, idx) => idx !== index))
  }

  async function handleCaptureScreen() {
    if (busy || attaching || ephemeral) return
    const mediaDevices = navigator.mediaDevices
    if (!mediaDevices || typeof mediaDevices.getDisplayMedia !== 'function') {
      setError('Screen capture is not supported in this browser. Use Cmd/Ctrl+Shift+S in the desktop app.')
      return
    }
    setError('')
    setAttaching(true)
    let stream: MediaStream | null = null
    try {
      stream = await mediaDevices.getDisplayMedia({ video: true, audio: false })
      const video = document.createElement('video')
      video.srcObject = stream
      video.muted = true
      await video.play()
      const canvas = document.createElement('canvas')
      canvas.width = video.videoWidth || 1280
      canvas.height = video.videoHeight || 720
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('Could not initialize canvas for screenshot')
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
      if (!blob) throw new Error('Failed to encode screenshot as PNG')
      const file = new File([blob], `screenshot-${Date.now()}.png`, { type: 'image/png' })
      setFiles((current) => [...current, file])
      textareaRef.current?.focus()
    } catch (err: unknown) {
      if (!(err instanceof DOMException && err.name === 'NotAllowedError')) {
        setError(errorMessage(err))
      }
    } finally {
      if (stream) {
        for (const track of stream.getTracks()) track.stop()
      }
      setAttaching(false)
    }
  }

  async function openAssistantDialog() {
    setAssistantDialogOpen(true)
    setAssistantsLoading(true)
    setAssistantsError('')
    try {
      const data = await listAssistants()
      setAssistants(data.assistants)
    } catch (err) {
      setAssistantsError(errorMessage(err))
    } finally {
      setAssistantsLoading(false)
    }
  }

  function applyAssistant(assistant: SavedAssistant) {
    const snippet = assistant.instructions.trim() || assistant.starterPrompts[0]?.trim() || ''
    if (snippet) {
      setInput((prev) => (prev.trim() ? `${prev.trimEnd()}\n\n${snippet}` : snippet))
    }
    setAssistantDialogOpen(false)
    textareaRef.current?.focus()
  }

  async function handleCreateAssistant(applyAfter: boolean) {
    const name = newAssistantName.trim()
    const instructions = newAssistantInstructions.trim()
    if (!name || !instructions || creatingAssistant) {
      setCreateAssistantError('Name and instructions are required.')
      return
    }
    setCreatingAssistant(true)
    setCreateAssistantError('')
    try {
      const { assistant } = await createAssistant({ name, instructions })
      setAssistants((current) => [assistant, ...current.filter((item) => item.id !== assistant.id)])
      setNewAssistantName('')
      setNewAssistantInstructions('')
      setAssistantCreateOpen(false)
      if (applyAfter) applyAssistant(assistant)
    } catch (err) {
      setCreateAssistantError(errorMessage(err))
    } finally {
      setCreatingAssistant(false)
    }
  }

  function selectSlashItem(item: SlashCompletionItem) {
    if (item.kind === 'prompt') {
      setInput(item.prompt.body)
      setSlashIndex(0)
      const placeholder = firstPromptPlaceholder(item.prompt.body)
      requestAnimationFrame(() => {
        const textarea = textareaRef.current
        if (!textarea) return
        textarea.focus()
        if (placeholder) textarea.setSelectionRange(placeholder.start, placeholder.end)
      })
      return
    }
    setInput(`/${item.slug} `)
    setSlashIndex(0)
    textareaRef.current?.focus()
  }

  function selectAtMention(item: AtMentionItem) {
    setInput((prev) => prev.replace(/@[a-z0-9_-]*$/i, `@${item.slug} `))
    setAtIndex(0)
    textareaRef.current?.focus()
  }

  async function submitNewChat() {
    if (busy || !activeDevice) return
    const text = input.trim()
    if (!text && files.length === 0) return
    setBusy(true)
    setError('')
    try {
      const harness: HarnessId = activeDevice.capabilities.harnesses.includes('opencode')
        ? 'opencode'
        : activeDevice.capabilities.harnesses[0] ?? 'opencode'
      await onStartChat({
        deviceId: activeDevice.id,
        harness,
        ...(model ? { model } : {}),
        ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
        ...(projectId ? { projectId } : {}),
        ...(mode === 'plan' ? { planMode: true } : {}),
        ...(mode === 'computer_use' ? { computerUse: true } : {}),
        ...(browserBridge && !ephemeral ? { browserBridge: true } : {}),
        ephemeral,
        prompt: text,
        files: ephemeral ? [] : files,
      })
      setInput('')
      setFiles([])
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void submitNewChat()
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (slashOpen) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setSlashIndex((idx) => (idx + 1) % slashMatches.length)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setSlashIndex((idx) => (idx - 1 + slashMatches.length) % slashMatches.length)
        return
      }
      if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey) {
        event.preventDefault()
        const picked = slashMatches[Math.min(slashIndex, slashMatches.length - 1)]
        if (picked) selectSlashItem(picked)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setInput('')
        return
      }
    }
    if (atOpen) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setAtIndex((idx) => (idx + 1) % atMatches.length)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setAtIndex((idx) => (idx - 1 + atMatches.length) % atMatches.length)
        return
      }
      if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey) {
        event.preventDefault()
        const picked = atMatches[Math.min(atIndex, atMatches.length - 1)]
        if (picked) selectAtMention(picked)
        return
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void submitNewChat()
    }
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (ephemeral) return
    const pasted = Array.from(event.clipboardData?.files ?? [])
    if (pasted.length > 0) {
      event.preventDefault()
      handleQueueFiles(pasted)
    }
  }

  function handleDragOver(event: DragEvent<HTMLFormElement>) {
    if (ephemeral) return
    event.preventDefault()
    setDragOver(true)
  }

  function handleDragLeave() {
    setDragOver(false)
  }

  function handleDrop(event: DragEvent<HTMLFormElement>) {
    event.preventDefault()
    setDragOver(false)
    if (ephemeral) return
    handleQueueFiles(event.dataTransfer?.files ?? null)
  }

  const modeLabel =
    mode === 'plan' ? 'Plan' : mode === 'computer_use' ? 'Computer use' : 'Standard'

  return (
    <div className="chat">
      <header className="chat-topbar">
        <div className="chat-topbar-left">
          {onOpenSidebar ? (
            <Tooltip content="Open sidebar" side="bottom">
              <button
                type="button"
                className={
                  sidebarCollapsed
                    ? 'chat-topbar-btn'
                    : 'chat-topbar-btn mobile-only-btn'
                }
                aria-label="Open workspace menu"
                onClick={onOpenSidebar}
              >
                <svg
                  viewBox="0 0 24 24"
                  width="18"
                  height="18"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <rect x="3" y="4" width="18" height="16" />
                  <path d="M9 4v16" />
                </svg>
              </button>
            </Tooltip>
          ) : null}
          <span className="chat-topbar-breadcrumb">
            {activeDevice ? (
              <>
                <span className="chat-topbar-device">{activeDevice.name}</span>
                <span className="chat-topbar-sep" aria-hidden="true">/</span>
              </>
            ) : null}
            <h1 className="chat-topbar-title">
              {ephemeral ? 'Temporary chat' : 'New conversation'}
            </h1>
          </span>
          {ephemeral ? <Tag tone="accent">Temporary</Tag> : null}
        </div>
      </header>

      <div className="new-chat-canvas">
        <div className="new-chat-inner">
          <div className="new-chat-hero">
            <span className="new-chat-mark" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="26" height="26">
                <path
                  fill="currentColor"
                  d="M12 4.8c4.9 0 9.1 2.9 11 7.2-1.9 4.3-6.1 7.2-11 7.2S2.9 16.3 1 12c1.9-4.3 6.1-7.2 11-7.2z"
                />
                <circle cx="12" cy="12" r="3.2" fill="var(--accent)" />
              </svg>
            </span>
            <Tag tone="warn">Early Alpha</Tag>
            {devices.length === 0 ? (
              <>
                <h2>Welcome to Overseeker</h2>
                <p className="muted">
                  Connect a computer to start chatting with agents, browsing files, and running
                  commands in {orgName}.
                </p>
                <div className="new-chat-empty-actions">
                  {onOpenFirstRunWizard ? (
                    <Button variant="primary" onClick={onOpenFirstRunWizard}>
                      Set up this computer
                    </Button>
                  ) : null}
                  <Button
                    variant={onOpenFirstRunWizard ? 'secondary' : 'primary'}
                    onClick={onOpenDevices}
                  >
                    {canManageDevices ? 'Add your first device' : 'View devices'}
                  </Button>
                  <Button variant="secondary" onClick={onOpenHelp}>
                    Setup &amp; help
                  </Button>
                </div>
              </>
            ) : (
              <>
                <h2>{ephemeral ? 'Temporary chat' : 'What are we working on?'}</h2>
                <p className="muted small">
                  {ephemeral
                    ? 'Not saved or searchable — discarded when closed. Only token usage counts persist.'
                    : `Pick a computer and model below, then type your prompt.`}
                </p>
              </>
            )}
          </div>

          {devices.length > 0 && activeDevice ? (
            <div className="composer-shell new-chat-composer-shell">
              <form
                className={dragOver ? 'composer composer-card drag-over' : 'composer composer-card'}
                onSubmit={handleSubmit}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
              >
                {files.length > 0 || cwd.trim() || selectedProject || ephemeral || (browserBridge && !ephemeral) ? (
                  <div className="composer-chips" aria-label="Active prompt context">
                    {browserBridge && !ephemeral ? (
                      <span className="pending-attachment">
                        My Chrome
                        {browserBridgeStatus?.online
                          ? ` · ${browserBridgeStatus.approvedTabs.length} ${browserBridgeStatus.approvedTabs.length === 1 ? 'tab' : 'tabs'}`
                          : ' · offline'}
                        <button
                          type="button"
                          className="ghost small"
                          aria-label="Turn off My Chrome"
                          onClick={() => setBrowserBridge(false)}
                        >
                          ×
                        </button>
                      </span>
                    ) : null}
                    {ephemeral ? (
                      <span className="pending-attachment">
                        Temporary chat
                        <button
                          type="button"
                          className="ghost small"
                          aria-label="Turn off temporary chat"
                          onClick={() => setEphemeral(false)}
                        >
                          ×
                        </button>
                      </span>
                    ) : null}
                    {cwd.trim() ? (
                      <span className="pending-attachment" title={cwd}>
                        Folder: {shortPath(cwd)}
                        <button
                          type="button"
                          className="ghost small"
                          aria-label="Clear working folder"
                          onClick={() => setCwd('')}
                        >
                          ×
                        </button>
                      </span>
                    ) : null}
                    {selectedProject ? (
                      <span className="pending-attachment">
                        Project: {selectedProject.name}
                        <button
                          type="button"
                          className="ghost small"
                          aria-label="Clear project"
                          onClick={() => setProjectId('')}
                        >
                          ×
                        </button>
                      </span>
                    ) : null}
                    {files.map((file, idx) => (
                      <span key={`${file.name}-${idx}`} className="pending-attachment">
                        {file.name} · {formatSize(file.size)}
                        <button
                          type="button"
                          className="ghost small"
                          aria-label={`Remove ${file.name}`}
                          onClick={() => handleRemoveFile(idx)}
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                ) : null}

                {error ? <Banner tone="danger">{error}</Banner> : null}
                {modelsError ? (
                  <p className="muted small composer-hint">
                    Could not list models on {activeDevice.name}; using device default.
                  </p>
                ) : null}
                {modelNote && !modelsLoading ? (
                  <Banner
                    tone="warn"
                    action={
                      modelNote.fix === 'device' ? (
                        <Button variant="secondary" size="sm" onClick={onOpenDevices}>
                          Open Devices
                        </Button>
                      ) : undefined
                    }
                  >
                    {modelNote.text}
                  </Banner>
                ) : null}

                <input
                  ref={fileInputRef}
                  type="file"
                  className="attach-input"
                  accept={ATTACHMENT_ACCEPT}
                  multiple
                  aria-label="Attach a file"
                  onChange={(event) => {
                    handleQueueFiles(event.target.files)
                    event.target.value = ''
                  }}
                />

                {slashOpen ? (
                  <ul className="slash-menu" role="listbox" aria-label="Slash commands, prompts, skills, and plugins">
                    {slashMatches.map((item, index) => (
                      <li key={item.key}>
                        <button
                          type="button"
                          role="option"
                          aria-selected={index === Math.min(slashIndex, slashMatches.length - 1)}
                          className={
                            index === Math.min(slashIndex, slashMatches.length - 1)
                              ? 'slash-item active'
                              : 'slash-item'
                          }
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => selectSlashItem(item)}
                        >
                          <span className="slash-name">/{item.trigger}</span>
                          {item.description ? (
                            <span className="muted small">{item.description}</span>
                          ) : null}
                          <span className="slash-scope">{item.badge}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : atOpen ? (
                  <ul className="slash-menu" role="listbox" aria-label="Mention skills, plugins, and MCP servers">
                    {atMatches.map((item, index) => (
                      <li key={item.key}>
                        <button
                          type="button"
                          role="option"
                          aria-selected={index === Math.min(atIndex, atMatches.length - 1)}
                          className={
                            index === Math.min(atIndex, atMatches.length - 1)
                              ? 'slash-item active'
                              : 'slash-item'
                          }
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => selectAtMention(item)}
                        >
                          <span className="slash-name">@{item.slug}</span>
                          <span className="muted small">{item.label}</span>
                          <span className="slash-scope">{item.badge}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : null}

                <textarea
                  ref={textareaRef}
                  className="composer-textarea"
                  aria-label="Message"
                  placeholder={
                    mode === 'plan'
                      ? 'Plan with the agent… (no file edits or terminal commands)'
                      : 'Ask anything… (Enter sends, Shift+Enter adds a line)'
                  }
                  value={input}
                  rows={2}
                  disabled={busy}
                  onChange={(event) => setInput(event.target.value)}
                  onKeyDown={handleKeyDown}
                  onPaste={handlePaste}
                />

                <div className="composer-bar">
                  <div className="composer-bar-left">
                    <DropdownMenu
                      side="top"
                      align="start"
                      ariaLabel="Add attachment or prompt option"
                      trigger={
                        <button
                          type="button"
                          className="composer-icon-btn ghost"
                          aria-label="Add attachment or option"
                          title="Attach file, screenshot, folder, assistant, or temporary chat"
                          disabled={busy || attaching}
                        >
                          <svg
                            viewBox="0 0 24 24"
                            width="16"
                            height="16"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            aria-hidden="true"
                          >
                            <path d="M12 5v14M5 12h14" />
                          </svg>
                        </button>
                      }
                    >
                      <DropdownMenuItem
                        disabled={ephemeral || attaching}
                        onSelect={() => fileInputRef.current?.click()}
                      >
                        Attach file…
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        disabled={ephemeral || attaching}
                        onSelect={() => void handleCaptureScreen()}
                      >
                        Capture screenshot
                      </DropdownMenuItem>
                      {canPickFolder ? (
                        <DropdownMenuItem onSelect={() => setFolderPickerOpen(true)}>
                          Working folder…
                        </DropdownMenuItem>
                      ) : null}
                      {projects.length > 0 && !ephemeral ? (
                        <DropdownMenuItem onSelect={() => setProjectDialogOpen(true)}>
                          Assign project…
                        </DropdownMenuItem>
                      ) : null}
                      {!ephemeral ? (
                        <DropdownMenuItem onSelect={() => void openAssistantDialog()}>
                          Use saved assistant…
                        </DropdownMenuItem>
                      ) : null}
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        onSelect={() => {
                          setEphemeral((prev) => {
                            const next = !prev
                            if (next) {
                              setFiles([])
                              setProjectId('')
                              setBrowserBridge(false)
                            }
                            return next
                          })
                        }}
                      >
                        {ephemeral ? '✓ Temporary chat' : 'Temporary chat'}
                      </DropdownMenuItem>
                    </DropdownMenu>

                    <Popover
                      open={devicePopoverOpen}
                      onOpenChange={setDevicePopoverOpen}
                      side="top"
                      align="start"
                      ariaLabel="Choose computer"
                      className="composer-popover"
                      trigger={
                        <button
                          type="button"
                          className="composer-chip-btn"
                          aria-label={`Computer: ${activeDevice.name}`}
                          title="Choose which computer runs this conversation"
                          disabled={busy}
                        >
                          <span
                            className={`dot ${providers?.deviceId === activeDevice.id && !modelsLoading ? (providers.error ? 'offline' : 'online') : activeDevice.status}`}
                            aria-hidden="true"
                          />
                          <span className="composer-chip-label">{activeDevice.name}</span>
                          <span className="composer-caret" aria-hidden="true">▾</span>
                        </button>
                      }
                    >
                      <div className="composer-popover-body">
                        <div className="composer-popover-title">Computer</div>
                        <ul className="composer-popover-list">
                          {devices.map((device) => (
                            <li key={device.id}>
                              <button
                                type="button"
                                className={
                                  device.id === activeDevice.id
                                    ? 'composer-popover-item selected'
                                    : 'composer-popover-item'
                                }
                                onClick={() => {
                                  onSelectDevice(device.id)
                                  setDevicePopoverOpen(false)
                                }}
                              >
                                <span className={`dot ${device.status}`} aria-hidden="true" />
                                <span className="composer-popover-item-name">{device.name}</span>
                                <span className="muted small">{device.kind}</span>
                              </button>
                            </li>
                          ))}
                        </ul>
                        <div className="composer-popover-foot">
                          {onOpenFirstRunWizard ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => {
                                setDevicePopoverOpen(false)
                                onOpenFirstRunWizard()
                              }}
                            >
                              Set up this computer
                            </Button>
                          ) : null}
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                              setDevicePopoverOpen(false)
                              onOpenDevices()
                            }}
                          >
                            Manage devices…
                          </Button>
                        </div>
                      </div>
                    </Popover>

                    <select
                      className="composer-select"
                      aria-label="Model for new conversation"
                      title={
                        chosenModel
                          ? modelFactsLine(chosenModel) || `Model: ${chosenModel.name}`
                          : 'Choose model (defaults to computer default)'
                      }
                      value={model}
                      disabled={busy || modelsLoading}
                      onChange={(event) => setModel(event.target.value)}
                    >
                      <option value="">
                        {modelsLoading
                          ? 'Loading models…'
                          : `Default${providers?.defaultModel ? ` (${shortModel(providers.defaultModel)})` : ''}`}
                      </option>
                      {model &&
                      !(providers?.providers ?? []).some((p) =>
                        p.models.some((candidate) => candidate.id === model),
                      ) ? (
                        <option value={model}>{shortModel(model)}</option>
                      ) : null}
                      {(providers?.providers ?? []).filter((p) => p.models.length > 0).map((provider) => (
                        <optgroup key={provider.id} label={provider.name}>
                          {provider.models.map((candidate) => (
                            <option key={candidate.id} value={candidate.id}>
                              {candidate.name}
                              {modelOptionSuffix(candidate)}
                            </option>
                          ))}
                        </optgroup>
                      ))}
                    </select>
                  </div>

                  <div className="composer-bar-right">
                    {!ephemeral && browserBridgeStatus?.paired ? (
                      <button
                        type="button"
                        className={browserBridge ? 'composer-chip-btn active' : 'composer-chip-btn'}
                        aria-pressed={browserBridge}
                        aria-label={
                          browserBridge
                            ? 'Disable My Chrome extension bridge'
                            : 'Enable My Chrome extension bridge'
                        }
                        title={
                          browserBridgeStatus.online
                            ? `My Chrome online (${browserBridgeStatus.approvedTabs.length} approved tab(s))`
                            : 'My Chrome extension paired (currently offline)'
                        }
                        disabled={busy}
                        onClick={() => setBrowserBridge((prev) => !prev)}
                      >
                        <span
                          className={`dot ${browserBridgeStatus.online ? 'online' : 'offline'}`}
                          aria-hidden="true"
                        />
                        <span className="composer-chip-label">My Chrome</span>
                      </button>
                    ) : null}

                    <DropdownMenu
                      side="top"
                      align="end"
                      ariaLabel="Run mode"
                      trigger={
                        <button
                          type="button"
                          className={
                            mode !== 'standard'
                              ? 'composer-chip-btn active'
                              : 'composer-chip-btn'
                          }
                          aria-label={`Mode: ${modeLabel}`}
                          title="Choose how the agent operates on this turn"
                          disabled={busy}
                        >
                          <span className="composer-chip-label">{modeLabel}</span>
                          <span className="composer-caret" aria-hidden="true">▾</span>
                        </button>
                      }
                    >
                      <DropdownMenuItem onSelect={() => setMode('standard')}>
                        {mode === 'standard' ? '✓ ' : ''}Standard — full coding &amp; tools
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => setMode('plan')}>
                        {mode === 'plan' ? '✓ ' : ''}Plan — read-only planning
                      </DropdownMenuItem>
                      {activeDevice.kind === 'open-terminal' && !ephemeral ? (
                        <DropdownMenuItem onSelect={() => setMode('computer_use')}>
                          {mode === 'computer_use' ? '✓ ' : ''}Computer use — desktop GUI
                        </DropdownMenuItem>
                      ) : null}
                    </DropdownMenu>

                    <DictationButton
                      compact
                      disabled={busy}
                      onTranscript={(spoken) =>
                        setInput((prev) =>
                          prev.trim() ? `${prev.replace(/\s+$/, '')} ${spoken}` : spoken,
                        )
                      }
                      onError={(msg) => setError(msg)}
                    />

                    <button
                      type="submit"
                      className="composer-send-btn primary"
                      aria-label="Send"
                      title="Send message"
                      disabled={busy || (!input.trim() && files.length === 0)}
                    >
                      <svg
                        viewBox="0 0 24 24"
                        width="16"
                        height="16"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <path d="M12 19V5M5 12l7-7 7 7" />
                      </svg>
                    </button>
                  </div>
                </div>
              </form>
            </div>
          ) : null}
        </div>
      </div>

      {folderPickerOpen && activeDevice ? (
        <FolderPickerModal
          deviceId={activeDevice.id}
          initialPath={cwd || undefined}
          onSelect={(picked) => {
            setCwd(picked)
            setFolderPickerOpen(false)
          }}
          onClose={() => setFolderPickerOpen(false)}
        />
      ) : null}

      <Dialog
        open={projectDialogOpen}
        onOpenChange={setProjectDialogOpen}
        title="Assign project"
        description="The project's instructions and files apply to every run in this conversation."
        ariaLabel="Assign project"
        size="sm"
        footer={
          <Button variant="primary" onClick={() => setProjectDialogOpen(false)}>
            Done
          </Button>
        }
      >
        <div className="field">
          <label htmlFor="new-chat-project-select">Project</label>
          <select
            id="new-chat-project-select"
            value={projectId}
            onChange={(event) => setProjectId(event.target.value)}
          >
            <option value="">No project</option>
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </div>
      </Dialog>

      <Dialog
        open={assistantDialogOpen}
        onOpenChange={setAssistantDialogOpen}
        title="Saved assistants"
        description="Picking an assistant inserts its instructions into your draft message."
        ariaLabel="Use saved assistant"
        size="sm"
        footer={
          <>
            <Button
              variant="ghost"
              disabled={creatingAssistant}
              onClick={() => {
                setAssistantCreateOpen((open) => !open)
                setCreateAssistantError('')
              }}
            >
              {assistantCreateOpen ? 'Cancel new' : '+ New assistant'}
            </Button>
            <Button variant="secondary" onClick={() => setAssistantDialogOpen(false)}>
              Close
            </Button>
          </>
        }
      >
        <div className="assistant-popover-body">
          {assistantCreateOpen ? (
            <div className="assistant-create-box">
              <input
                type="text"
                placeholder="Assistant name (e.g. Code Reviewer)"
                aria-label="New assistant name"
                value={newAssistantName}
                disabled={creatingAssistant}
                onChange={(event) => {
                  setNewAssistantName(event.target.value)
                  setCreateAssistantError('')
                }}
              />
              <textarea
                rows={3}
                placeholder="Instructions to insert into the draft composer…"
                aria-label="New assistant instructions"
                value={newAssistantInstructions}
                disabled={creatingAssistant}
                onChange={(event) => {
                  setNewAssistantInstructions(event.target.value)
                  setCreateAssistantError('')
                }}
              />
              {createAssistantError ? (
                <div className="error small" role="alert">
                  {createAssistantError}
                </div>
              ) : null}
              <div className="assistant-create-actions">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={creatingAssistant}
                  onClick={() => void handleCreateAssistant(false)}
                >
                  Save
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={creatingAssistant}
                  onClick={() => void handleCreateAssistant(true)}
                >
                  Save &amp; use
                </Button>
              </div>
            </div>
          ) : null}
          {assistantsLoading ? (
            <div className="muted small assistant-popover-status">Loading assistants…</div>
          ) : assistantsError ? (
            <Banner tone="danger">{assistantsError}</Banner>
          ) : assistants.length === 0 ? (
            <div className="muted small assistant-popover-status">
              No saved assistants yet. Click + New assistant to create one.
            </div>
          ) : (
            assistants.map((assistant) => (
              <button
                key={assistant.id}
                type="button"
                className="slash-item assistant-item"
                onClick={() => applyAssistant(assistant)}
              >
                <span className="slash-name assistant-item-name">
                  <span>{assistant.name}</span>
                  {assistant.isOrgShared ? <Tag tone="accent">Org</Tag> : null}
                </span>
                {assistant.description ? (
                  <span className="muted small">{assistant.description}</span>
                ) : null}
              </button>
            ))
          )}
        </div>
      </Dialog>
    </div>
  )
}

function shortPath(path: string): string {
  const parts = path.replace(/\/+$/, '').split('/').filter(Boolean)
  if (parts.length <= 2) return path
  return `…/${parts.slice(-2).join('/')}`
}

function shortModel(modelId: string): string {
  const idx = modelId.lastIndexOf('/')
  return idx >= 0 ? modelId.slice(idx + 1) : modelId
}

function formatSize(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} B`
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`
}
