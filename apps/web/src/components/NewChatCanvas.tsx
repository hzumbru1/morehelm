import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ClipboardEvent, DragEvent, FormEvent, KeyboardEvent } from 'react'
import type { OwnerAgentId } from '@morehelm/shared'
import type {
  AtMentionItem,
  BrowserBridgeStatus,
  ConversationApprovalMode,
  Device,
  DeviceAgentHealth,
  DeviceProviders,
  DeviceSandboxMode,
  HarnessId,
  McpServer,
  OrgGovernancePolicy,
  OrgPlugin,
  OrgSkill,
  Project,
  SavedPrompt,
  SlashCompletionItem,
  WebSearchSettingsView,
} from '@morehelm/shared'
import {
  filterAtMentions,
  filterSlashCompletions,
  firstPromptPlaceholder,
  slashCommandQuery,
} from '@morehelm/shared'
import {
  consumePendingScreenshot,
  createAssistant,
  errorMessage,
  getBrowserBridgeStatus,
  getDeviceAgents,
  getDeviceProviders,
  listAssistants,
  listMcpServers,
  listOrgPlugins,
  listOrgSkills,
  listProjectPrompts,
  listUserPrompts,
  getWebSearchSettings,
} from '../api.js'
import { attachmentMimeType } from '../attachment-types.js'
import type { SavedAssistant } from '../api.js'
import { composerModeSettings, composerModeState } from '../composer-mode.js'
import { usePersistedEffort } from '../composer-effort.js'
import { listingFor, skippedDefaultNote } from '../default-models.js'
import { BrandMark } from './BrandMark'
import { AtAutocompleteMenu, SlashAutocompleteMenu } from './ComposerAutocomplete.js'
import { ComposerControls, type ComposerConnectorItem, type ComposerEffort } from './ComposerControls.js'
import { defaultEnabledMcpNames, loadConnectedApps, mcpToolRows, mergeDefaultSelections, useSkillChoices, type ConnectedHubConnector } from './composerTools.js'
import { ComposerSetup } from './ComposerSetup.js'
import { DictationButton } from './DictationButton.js'
import { FolderPickerModal } from './FolderPickerModal.js'
import { useGitBranch } from './ChatWorktree.js'
import {
  Banner,
  Button,
  Dialog,
  Icon,
  StatusDot,
  Switch,
  Tag,
  Tooltip,
} from '../ui/index.js'
import { deviceStatusDotState, dotToStatusDotState, modelListNote } from '../device-state.js'
import { NEW_CHAT_STARTERS } from '../ux-wave2.js'
import { loadDraft, saveDraft } from '../drafts.js'
import { attachmentContextWarning, isPastedText, pastedTextFile } from '../large-paste.js'

export interface StartChatPayload {
  deviceId: string
  harness: HarnessId
  model?: string
  cwd?: string
  projectId?: string
  planMode: boolean
  approvalMode: ConversationApprovalMode
  effort: ComposerEffort
  computerUse?: boolean
  browserBridge?: boolean
  enabledMcpServers?: string[]
  enabledConnectors?: string[]
  ephemeral?: boolean
  /** Give the new chat its own git worktree and branch. */
  worktree?: boolean
  prompt: string
  files: File[]
}

export interface NewChatCanvasProps {
  devices: Device[]
  deviceHealth?: Record<string, DeviceAgentHealth>
  selectedDeviceId: string | null
  onSelectDevice: (deviceId: string) => void
  projects: Project[]
  /** Workspace policy, which can rule out the modes that approve on their own. */
  orgGovernance?: OrgGovernancePolicy | null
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
  /** Text already in the box, for the person to change or send. */
  initialPrompt?: string
  /** Keeps the unsent message for this person. */
  currentUserId?: string
}

/** Every new chat starts here, whatever the last one used. */
const ASK_FIRST = composerModeSettings('ask', 'none')

export function NewChatCanvas({
  devices,
  deviceHealth = {},
  selectedDeviceId,
  onSelectDevice,
  projects,
  orgGovernance = null,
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
  initialPrompt = '',
  currentUserId,
}: NewChatCanvasProps) {
  const activeDevice =
    devices.find((device) => device.id === selectedDeviceId) ?? devices[0] ?? null
  const [input, setInput] = useState(
    () => initialPrompt || (currentUserId && !initialEphemeral ? loadDraft(currentUserId, 'new').text : ''),
  )
  const [model, setModel] = useState('')
  const [cwd, setCwd] = useState('')
  const [projectId, setProjectId] = useState(initialProjectId ?? '')
  const [modeSettings, setModeSettings] = useState(ASK_FIRST)
  const [computerUse, setComputerUse] = useState(false)
  const [effort, setEffort] = usePersistedEffort()
  const [browserBridge, setBrowserBridge] = useState(false)
  const [browserBridgeStatus, setBrowserBridgeStatus] = useState<BrowserBridgeStatus | null>(null)
  const [ephemeral, setEphemeral] = useState(initialEphemeral)
  const [files, setFiles] = useState<File[]>([])
  useEffect(() => {
    if (currentUserId && !ephemeral) saveDraft(currentUserId, 'new', { text: input, attachments: [] })
  }, [currentUserId, ephemeral, input])
  const [listing, setListing] = useState<DeviceProviders | null>(null)
  const providers = listingFor(listing, activeDevice?.id)
  const [modelsLoading, setModelsLoading] = useState(false)
  // Claude and Codex, when the computer has them and it is this person's own.
  const [ownAgents, setOwnAgents] = useState<{ deviceId: string; agents: OwnerAgentId[] } | null>(null)
  const [chosenAgent, setChosenAgent] = useState<HarnessId>('opencode')
  const agents = ownAgents && ownAgents.deviceId === activeDevice?.id ? ownAgents.agents : []
  const agent: HarnessId = agents.find((id) => id === chosenAgent) ?? 'opencode'
  const [modelsError, setModelsError] = useState('')
  const [defaultChanges, setDefaultChanges] = useState(0)
  const [folderPickerOpen, setFolderPickerOpen] = useState(false)
  const [worktree, setWorktree] = useState(false)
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
  // Enabled MCP servers and connected apps default ON for new chats; manual toggles stick.
  const [enabledMcps, setEnabledMcps] = useState<string[]>([])
  const [connectedApps, setConnectedApps] = useState<ConnectedHubConnector[]>([])
  const [enabledConnectors, setEnabledConnectors] = useState<string[]>([])
  const touchedMcpsRef = useRef<Set<string>>(new Set())
  const touchedConnectorsRef = useRef<Set<string>>(new Set())
  const [webSearch, setWebSearch] = useState<WebSearchSettingsView | null>(null)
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

  useEffect(() => {
    let active = true
    void loadConnectedApps().then((list) => {
      if (!active) return
      setConnectedApps(list)
      setEnabledConnectors((cur) => mergeDefaultSelections(cur, list.map((a) => a.key), touchedConnectorsRef.current))
    })
    getWebSearchSettings()
      .then((loaded) => {
        if (active) setWebSearch(loaded)
      })
      .catch(() => {})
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
      setListing(null)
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
      // Auto and Accept edits were chosen for the other computer.
      setModeSettings(ASK_FIRST)
    }
    if (activeDevice.kind !== 'open-terminal') setComputerUse(false)
    getDeviceProviders(activeDevice.id, undefined, agent)
      .then((loaded) => {
        if (!cancelled) setListing(loaded)
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setListing(null)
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
  }, [activeDevice?.id, providersRefreshKey, defaultChanges, agent])

  useEffect(() => {
    if (!activeDevice || activeDevice.kind !== 'open-terminal') return
    let cancelled = false
    getDeviceAgents(activeDevice.id)
      .then((found) => {
        if (!cancelled) setOwnAgents({ deviceId: activeDevice.id, agents: found.agents.map((row) => row.harness) })
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeDevice?.id, providersRefreshKey])

  // Another agent has other models.
  function chooseAgent(next: HarnessId) {
    setChosenAgent(next)
    setModel('')
    setListing(null)
  }

  // Until the new list arrives no default is shown or sent, and the hub fills it in.
  const reloadDefault = useCallback(() => {
    setListing(null)
    setDefaultChanges((n) => n + 1)
  }, [])

  // This screen stays open behind Settings, where the default model is changed.
  useEffect(() => {
    window.addEventListener('morehelm:default-model-changed', reloadDefault)
    return () => window.removeEventListener('morehelm:default-model-changed', reloadDefault)
  }, [reloadDefault])

  useEffect(() => {
    if (!initialModel) return
    setModel(initialModel)
    onInitialModelConsumed?.()
  }, [initialModel, onInitialModelConsumed])

  // Load saved prompts, org skills, plugins, and MCP servers for `/` and `@` autocomplete.
  useEffect(() => {
    let active = true
    void Promise.all([
      listUserPrompts().catch(() => [] as SavedPrompt[]),
      projectId ? listProjectPrompts(projectId).catch(() => [] as SavedPrompt[]) : Promise.resolve([] as SavedPrompt[]),
    ]).then(([userPrompts, projectPrompts]) => {
      if (active) setSavedPrompts([...projectPrompts, ...userPrompts])
    })
    void Promise.all([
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

  const modelNote = activeDevice ? modelListNote(activeDevice, providers) : null


  const { skills } = useSkillChoices(undefined, busy, setError)
  // Only an OpenCode chat on the hub takes per-chat MCP servers.
  const mcpRemoteDevice = activeDevice?.kind === 'open-terminal'
  const toggled = (list: string[], key: string) =>
    list.includes(key) ? list.filter((item) => item !== key) : [...list, key]
  const opencode = Boolean(activeDevice?.capabilities.harnesses.includes('opencode'))
  const defaultMcps = useMemo(
    () => defaultEnabledMcpNames(orgMcps, { remoteDevice: mcpRemoteDevice, opencode }),
    [orgMcps, mcpRemoteDevice, opencode],
  )
  const attachableMcpSet = useMemo(() => new Set(defaultMcps), [defaultMcps])
  useEffect(() => {
    setEnabledMcps((cur) => mergeDefaultSelections(cur, defaultMcps, touchedMcpsRef.current, attachableMcpSet))
  }, [defaultMcps, attachableMcpSet])
  const selectedAttachableMcps = enabledMcps.filter((name) => attachableMcpSet.has(name))
  const webSearchConfigured = Boolean(webSearch && webSearch.provider !== 'disabled')
  const composerConnectors: ComposerConnectorItem[] = [
    ...mcpToolRows(orgMcps, selectedAttachableMcps, {
      remoteDevice: mcpRemoteDevice,
      opencode,
    }),
    ...connectedApps.map((app) => ({
      id: `connector:${app.key}`,
      name: app.name,
      description: app.description,
      enabled: enabledConnectors.includes(app.key),
    })),
  ]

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

  const skippedDefault =
    model || modelsLoading ? '' : skippedDefaultNote(providers?.chatDefault, activeDevice?.name ?? '')

  const chosenId = model || providers?.chatDefault?.model || providers?.defaultModel
  const contextWarning = attachmentContextWarning(
    files.map((file) => ({ mimeType: attachmentMimeType(file), sizeBytes: file.size })),
    providers?.providers.flatMap((provider) => provider.models).find((candidate) => candidate.id === chosenId)?.context
      ?.served,
  )
  const branch = useGitBranch(activeDevice?.id, cwd.trim())

  async function submitNewChat() {
    if (busy || !activeDevice) return
    const text = input.trim()
    if (!text && files.length === 0) return
    setBusy(true)
    setError('')
    try {
      const harness: HarnessId = agent !== 'opencode'
        ? agent
        : activeDevice.capabilities.harnesses.includes('opencode')
          ? 'opencode'
          : activeDevice.capabilities.harnesses[0] ?? 'opencode'
      // Send the default this screen shows, so the chat cannot start with another.
      const chosenModel = model || (harness === 'opencode' && providers?.chatDefault?.model)
      await onStartChat({
        deviceId: activeDevice.id,
        harness,
        ...(chosenModel ? { model: chosenModel } : {}),
        ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
        ...(projectId ? { projectId } : {}),
        ...modeSettings,
        ...(computerUse ? { computerUse: true } : {}),
        effort,
        ...(browserBridge && !ephemeral ? { browserBridge: true } : {}),
        ...(selectedAttachableMcps.length > 0 ? { enabledMcpServers: selectedAttachableMcps } : {}),
        ...(enabledConnectors.length > 0 ? { enabledConnectors } : {}),
        ephemeral,
        ...(worktree && branch && !ephemeral ? { worktree: true } : {}),
        prompt: text,
        files: ephemeral ? [] : files,
      })
      // Starting the chat closes this screen, so the save above never sees the empty box.
      if (currentUserId && !ephemeral) saveDraft(currentUserId, 'new', { text: '', attachments: [] })
      setInput('')
      setFiles([])
    } catch (err) {
      setError(errorMessage(err))
      // The default shown may be out of date, for example after a change of workspace rules.
      if (!model) reloadDefault()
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
      return
    }
    const textFile = pastedTextFile(event.clipboardData.getData('text/plain'))
    if (textFile) {
      event.preventDefault()
      handleQueueFiles([textFile])
    }
  }

  async function handleShowAsText(index: number) {
    const text = await files[index]!.text()
    setInput((current) => (current ? `${current}\n${text}` : text))
    handleRemoveFile(index)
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

  const deviceSandbox: DeviceSandboxMode = activeDevice?.sandbox?.mode ?? 'none'
  // Temporary chats always ask, and cannot change that.
  const modeState = ephemeral
    ? null
    : composerModeState({
        ...modeSettings,
        sandbox: deviceSandbox,
        allowUnsandboxed: orgGovernance?.allowAutoApproveUnsandboxed !== false,
      })
  const composerActions = [
    { label: 'Attach file…', disabled: ephemeral || attaching, onSelect: () => fileInputRef.current?.click() },
    { label: 'Capture screenshot', disabled: ephemeral || attaching, onSelect: () => void handleCaptureScreen() },
    ...(projects.length > 0 && !ephemeral
      ? [{ label: 'Assign project…', onSelect: () => setProjectDialogOpen(true) }]
      : []),
    ...(ephemeral ? [] : [{ label: 'Use saved assistant…', onSelect: () => void openAssistantDialog() }]),
    {
      label: ephemeral ? 'Turn off temporary chat' : 'Temporary chat',
      onSelect: () => {
        if (!ephemeral) {
          if (currentUserId) saveDraft(currentUserId, 'new', { text: '', attachments: [] })
          setFiles([])
          setProjectId('')
          setBrowserBridge(false)
          setComputerUse(false)
          setModeSettings(ASK_FIRST)
        }
        setEphemeral(!ephemeral)
      },
    },
  ]

  const activeDeviceDotState = activeDevice
    ? providers?.deviceId === activeDevice.id && !modelsLoading && modelNote
      ? dotToStatusDotState(modelNote.dot)
      : deviceStatusDotState(activeDevice, deviceHealth[activeDevice.id])
    : 'idle'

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
                <Icon name="panel-left" size={18} />
              </button>
            </Tooltip>
          ) : null}
          <span className="chat-topbar-breadcrumb">
            {activeDevice ? (
              <>
                <StatusDot state={activeDeviceDotState} size="sm" />
                <span className="chat-topbar-device">{activeDevice.name}</span>
                <span className="chat-topbar-sep" aria-hidden="true">/</span>
              </>
            ) : null}
            <h1 className="chat-topbar-title">
              {ephemeral ? 'Private chat' : 'New conversation'}
            </h1>
          </span>
          {ephemeral ? <Tag tone="accent">Private</Tag> : null}
        </div>
      </header>

      <div className="new-chat-canvas">
        <div className="new-chat-inner">
          <div className="new-chat-hero">
            <span className="new-chat-mark" aria-hidden="true">
              <BrandMark size={26} />
            </span>
            {devices.length === 0 ? (
              <>
                <h2>Welcome to MoreHelm</h2>
                <p className="muted">
                  Connect a device to start chatting with agents, browsing files, and running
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
                <h2>{ephemeral ? 'Private chat' : 'What are we working on?'}</h2>
                <p className="muted small">
                  {ephemeral
                    ? 'Not saved or searchable. Discarded when closed.'
                    : 'Pick a starter below or write a prompt.'}
                </p>
              </>
            )}
          </div>

          {devices.length > 0 && activeDevice && !ephemeral && !input.trim() ? (
            <div className="new-chat-starters" role="group" aria-label="Starter prompts">
              {NEW_CHAT_STARTERS.map((starter) => (
                <button
                  key={starter.id}
                  type="button"
                  className="new-chat-starter-card"
                  onClick={() => {
                    setInput(starter.prompt)
                    requestAnimationFrame(() => textareaRef.current?.focus())
                  }}
                >
                  <span className="new-chat-starter-head">
                    <span className="new-chat-starter-icon" aria-hidden="true">
                      <Icon name={starter.icon} size={15} />
                    </span>
                    <span className="new-chat-starter-title">{starter.title}</span>
                    <Icon name="arrow-right" size={14} className="new-chat-starter-arrow" />
                  </span>
                  <span className="muted small new-chat-starter-summary">{starter.summary}</span>
                </button>
              ))}
            </div>
          ) : null}

          {devices.length > 0 && activeDevice ? (
            <div className="composer-shell new-chat-composer-shell">
              <form
                className={dragOver ? 'composer composer-card drag-over' : 'composer composer-card'}
                onSubmit={handleSubmit}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
              >
                {files.length > 0 || selectedProject || ephemeral || computerUse || browserBridge ? (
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
                    {computerUse ? (
                      <span className="pending-attachment">
                        Computer use
                        <button
                          type="button"
                          className="ghost small"
                          aria-label="Turn off computer use"
                          onClick={() => setComputerUse(false)}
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
                        {isPastedText(file.name) ? 'Pasted text' : file.name} · {formatSize(file.size)}
                        {isPastedText(file.name) ? (
                          <button type="button" className="ghost small" onClick={() => void handleShowAsText(idx)}>
                            Show as text
                          </button>
                        ) : null}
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

                {contextWarning ? <Banner tone="warn">{contextWarning}</Banner> : null}
                {error ? <Banner tone="danger">{error}</Banner> : null}
                {skippedDefault ? (
                  <p className="muted small composer-hint">{skippedDefault}</p>
                ) : null}
                {modelsError ? (
                  <p className="muted small composer-hint">
                    Could not list models on {activeDevice.name}; using the default model.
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
                  multiple
                  aria-label="Attach a file"
                  onChange={(event) => {
                    handleQueueFiles(event.target.files)
                    event.target.value = ''
                  }}
                />

                {slashOpen ? (
                  <SlashAutocompleteMenu
                    items={slashMatches}
                    activeIndex={slashIndex}
                    onSelect={selectSlashItem}
                  />
                ) : atOpen ? (
                  <AtAutocompleteMenu
                    items={atMatches}
                    activeIndex={atIndex}
                    onSelect={selectAtMention}
                  />
                ) : null}

                <textarea
                  ref={textareaRef}
                  className="composer-textarea"
                  aria-label="Message"
                  placeholder={
                    modeSettings.planMode
                      ? 'Plan with the agent… (read-only)'
                      : 'Ask anything…'
                  }
                  value={input}
                  rows={2}
                  disabled={busy}
                  onChange={(event) => setInput(event.target.value)}
                  onKeyDown={handleKeyDown}
                  onPaste={handlePaste}
                />

                {modeState?.note ? (
                  <p className="muted small composer-hint">{modeState.note}</p>
                ) : null}

                <div className="composer-bar">
                  <div className="composer-bar-left">
                    <ComposerControls
                      disabled={busy}
                      actions={composerActions}
                      webSearchAvailable={webSearchConfigured}
                      webSearchEnabled={webSearchConfigured && !modeSettings.planMode}
                      onToggleWebSearch={webSearchConfigured ? undefined : () => {}}
                      connectors={ephemeral ? undefined : composerConnectors}
                      connectorsDisabledNote={
                        modeSettings.planMode ? 'Plan mode is on. MCP servers and app changes are paused.' : undefined
                      }
                      onToggleConnector={(id) => {
                        if (id.startsWith('mcp:')) {
                          const name = id.slice(4)
                          touchedMcpsRef.current.add(name)
                          setEnabledMcps((on) => toggled(on, name))
                        } else {
                          const key = id.slice(10)
                          touchedConnectorsRef.current.add(key)
                          setEnabledConnectors((on) => toggled(on, key))
                        }
                      }}
                      skills={skills}
                      computerUseAvailable={activeDevice.kind === 'open-terminal' && !ephemeral}
                      computerUseEnabled={computerUse}
                      onToggleComputerUse={(on) => {
                        setComputerUse(on)
                        // Plan reads only, so the two do not go together.
                        if (on && modeSettings.planMode) setModeSettings(ASK_FIRST)
                      }}
                      browserBridgeAvailable={!ephemeral && Boolean(browserBridgeStatus?.paired)}
                      browserBridgeEnabled={browserBridge && !ephemeral}
                      browserBridgeOnline={Boolean(browserBridgeStatus?.online)}
                      onToggleBrowserBridge={setBrowserBridge}
                    />
                    <ComposerSetup
                      disabled={busy}
                      where={{
                        name: activeDevice.name,
                        status: activeDeviceDotState,
                        sandbox: deviceSandbox,
                        computers: devices.map((device) => ({
                          id: device.id,
                          name: device.name,
                          status: deviceStatusDotState(device, deviceHealth[device.id]),
                          current: device.id === activeDevice.id,
                          hint: '',
                        })),
                        onPick: onSelectDevice,
                        folder: cwd.trim(),
                        onPickFolder: canPickFolder ? () => setFolderPickerOpen(true) : undefined,
                        actions: [
                          ...(onOpenFirstRunWizard
                            ? [{ label: 'Set up this device', onSelect: onOpenFirstRunWizard }]
                            : []),
                          { label: 'Manage devices…', onSelect: onOpenDevices },
                        ],
                      }}
                      model={{
                        agent: agents.length > 0
                          ? { value: agent, choose: { options: ['opencode', ...agents], onChange: chooseAgent } }
                          : undefined,
                        providers,
                        chatDefault: providers?.chatDefault,
                        loading: modelsLoading,
                        value: model || null,
                        disabled: busy || modelsLoading,
                        onChange: (id) => setModel(id ?? ''),
                        effort: ephemeral ? undefined : { value: effort, onChange: setEffort },
                      }}
                      mode={
                        modeState
                          ? {
                              state: modeState,
                              sandbox: deviceSandbox,
                              computerName: activeDevice.name,
                              disabled: busy,
                              onChange: (settings) => {
                                setModeSettings(settings)
                                if (settings.planMode) setComputerUse(false)
                              },
                            }
                          : undefined
                      }
                    />
                  </div>

                  <div className="composer-bar-right">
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
                {branch && !ephemeral ? (
                  <Switch
                    checked={worktree}
                    onCheckedChange={setWorktree}
                    disabled={busy}
                    label="Own worktree"
                    description={`A separate folder and branch from ${branch}. Uncommitted changes stay where they are.`}
                  />
                ) : null}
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

function formatSize(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} B`
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`
}
