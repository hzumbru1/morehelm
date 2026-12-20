import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ClipboardEvent, DragEvent, FormEvent, KeyboardEvent } from 'react'
import type {
  ChatAttachment,
  ChatMessage,
  Conversation,
  ConversationContext,
  ModelSwitchWarning,
  ComputerUseFirstAction,
  ConversationCheckpoint,
  Device,
  DeviceProviders,
  McpServer,
  OrgPlugin,
  OrgSkill,
  Project,
  QueuedPrompt,
  RewindResult,
  SavedPrompt,
  StreamEvent,
  Usage,
  UserOrgSkillSettings,
} from '@overseeker/shared'
import { contextMeterReading, filterSavedPrompts, firstPromptPlaceholder, modelFactsLine, modelOptionSuffix, modelSwitchWarning, slashCommandQuery } from '@overseeker/shared'
import {
  ATTACHMENT_ACCEPT,
  ApiError,
  cancelEphemeralRun,
  cancelQueuedPrompt,
  cancelRun,
  consumePendingScreenshot,
  conversationExportUrl,
  createAssistant,
  deleteAttachment,
  errorMessage,
  forkConversation,
  getAttachment,
  getConversationContext,
  getDeviceProviders,
  getUserOrgSkillSettings,
  isRunnableDevice,
  listAssistants,
  listAvailablePrompts,
  listCheckpoints,
  listEphemeralMessages,
  listMcpServers,
  listMessages,
  listOrgPlugins,
  listOrgSkills,
  listQueuedPrompts,
  respondEphemeralPermission,
  respondPermission,
  rewindCheckpoint,
  sendEphemeralPrompt,
  sendPrompt,
  setMessageHidden,
  subscribeEphemeralEvents,
  subscribeEvents,
  regenerateConversationMessage,
  truncateConversationMessages,
  updateConversation,
  updateUserOrgSkillSettings,
  uploadAttachment,
} from '../api.js'
import type { SavedAssistant } from '../api.js'
import { DiffPreview, isDiffTool } from './DiffView.js'
import { ConversationFiles } from './ConversationFiles.js'
import { ArtifactsPanel } from './Artifacts.js'
import { DictationButton } from './DictationButton.js'
import { FolderPickerModal } from './FolderPickerModal.js'
import { GitDiffPane } from './GitDiffPane.js'
import { ContextInspector } from './ContextInspector.js'
import { extractArtifactsFromMessages } from '@overseeker/shared'
import { Banner, Button, Dialog, Popover, ResizeHandle, Tag, useResizablePane } from '../ui/index.js'

interface ChatProps {
  conversation: Conversation
  device: Device | null
  /** Projects for the header assignment picker. */
  projects: Project[]
  onRunFinished: () => void
  /** The conversation's model changed; the parent keeps its copy in step. */
  onModelChanged?: (model: string | null) => void
  /** The conversation's working directory changed; the parent keeps its copy in step. */
  onCwdChanged?: (cwd: string | null) => void
  /** Plan mode changed; the parent keeps its copy in step. */
  onPlanModeChanged?: (planMode: boolean) => void
  /** Computer use changed; the parent keeps its copy in step. */
  onComputerUseChanged?: (computerUse: boolean) => void
  /** Per-conversation enabled MCP servers changed (#13). */
  onEnabledMcpServersChanged?: (servers: string[] | null) => void
  /** Open the device's Desktop pane so the user can watch GUI computer-use runs. */
  onOpenDesktop?: () => void
  /** The conversation's project changed; the parent keeps its copy in step. */
  onProjectChanged?: (projectId: string | null) => void
  /** Restore an archived conversation (the archived banner's button). */
  onRestoreConversation?: (id: string) => Promise<void>
  /** Signed-in user id, used to filter fork target devices to runnable ones. */
  currentUserId?: string
  /** The signed-in user's runnable devices (fork targets for a shared conversation). */
  ownDevices?: Device[]
  /** A fork completed; the parent selects the new conversation. */
  onForked?: (conversation: Conversation) => void
  /** Close and discard an ephemeral conversation. */
  onCloseEphemeral?: () => void
  /** Desktop screenshot-to-chat handoff id (`?screenshot=<id>`); null for none. */
  pendingScreenshotId?: string | null
  /** Called once the pending screenshot id has been consumed. */
  onPendingScreenshotConsumed?: () => void
  /** Message to scroll to and flash (search deep link); null for none. */
  highlightMessageId?: string | null
  /** Called once the highlighted message has been scrolled into view. */
  onHighlightConsumed?: () => void
}

interface ToolCallState {
  id: string
  name: string
  args: unknown
  ok?: boolean
  result?: unknown
}

type ComputerApprovalState = Extract<StreamEvent, { type: 'computer_use.approval_request' }>

interface PermissionState {
  id: string
  tool: string
  options: { id: string; label: string }[]
  /** Raw tool-call arguments, when the agent reported them (used for diffs). */
  args?: unknown
}


/** Avatar tile for a message row: the eye for the assistant, a label tile
 *  for everyone else. System messages render without one (centred notice). */
function MessageAvatar({ role }: { role: string }) {
  if (role === 'assistant') {
    return (
      <span className="msg-avatar assistant" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="18" height="18">
          <path
            fill="currentColor"
            d="M12 4.8c4.9 0 9.1 2.9 11 7.2-1.9 4.3-6.1 7.2-11 7.2S2.9 16.3 1 12c1.9-4.3 6.1-7.2 11-7.2z"
          />
          <circle cx="12" cy="13.6" r="3.1" fill="var(--accent-container)" />
        </svg>
      </span>
    )
  }
  const avatarClass =
    role === 'user'
      ? 'msg-avatar msg-avatar-user'
      : role === 'tool'
        ? 'msg-avatar msg-avatar-tool'
        : 'msg-avatar'
  return (
    <span className={avatarClass} aria-hidden="true">
      {role === 'user' ? 'You' : role === 'tool' ? '{}' : role.slice(0, 1).toUpperCase()}
    </span>
  )
}

export function Chat({
  conversation,
  device,
  projects,
  onRunFinished,
  onModelChanged,
  onCwdChanged,
  onPlanModeChanged,
  onComputerUseChanged,
  onEnabledMcpServersChanged,
  onOpenDesktop,
  onProjectChanged,
  onRestoreConversation,
  currentUserId,
  ownDevices,
  onForked,
  onCloseEphemeral,
  pendingScreenshotId,
  onPendingScreenshotConsumed,
  highlightMessageId,
  onHighlightConsumed,
}: ChatProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [streamText, setStreamText] = useState('')
  const [thinking, setThinking] = useState('')
  const [tools, setTools] = useState<ToolCallState[]>([])
  const [permission, setPermission] = useState<PermissionState | null>(null)
  /** The hub's own desktop-approval card, while a run waits on it. */
  const [computerApproval, setComputerApproval] = useState<ComputerApprovalState | null>(null)
  /** How the last desktop card ended, when that isn't obvious from the run. */
  const [computerApprovalNotice, setComputerApprovalNotice] = useState('')
  const [usage, setUsage] = useState<Usage | null>(null)
  /** The last recorded run's context reading; null until loaded or for temporary chats. */
  const [lastContext, setLastContext] = useState<ConversationContext | null>(null)
  /** Readings from the run in flight, which outrank the recorded one while they exist. */
  const [liveContext, setLiveContext] = useState<{ used: number; size?: number } | null>(null)
  const [compacting, setCompacting] = useState(false)
  const [inspectorOpen, setInspectorOpen] = useState(false)
  /** A model switch waiting on the overflow dialog; never a refusal, just a question. */
  const [pendingSwitch, setPendingSwitch] = useState<{
    next: string | null
    warning: ModelSwitchWarning
  } | null>(null)
  const [running, setRunning] = useState(false)
  const [input, setInput] = useState('')
  // Fork-to-continue (shared conversations are read-only): the target must be
  // one of the signed-in user's runnable devices (owned or full-access grant).
  const runnableForkDevices = useMemo(
    () =>
      (ownDevices ?? []).filter((candidate) =>
        currentUserId
          ? isRunnableDevice(candidate, currentUserId)
          : !candidate.disconnectedAt && candidate.accessLevel !== 'read',
      ),
    [ownDevices, currentUserId],
  )
  const [forkDeviceId, setForkDeviceId] = useState('')
  const [forkBusy, setForkBusy] = useState(false)
  const [forkError, setForkError] = useState('')
  useEffect(() => {
    if (runnableForkDevices.length === 0) {
      if (forkDeviceId) setForkDeviceId('')
      return
    }
    if (!runnableForkDevices.some((candidate) => candidate.id === forkDeviceId)) {
      setForkDeviceId(runnableForkDevices[0]?.id ?? '')
    }
  }, [forkDeviceId, runnableForkDevices])

  const branchTargetDeviceId =
    forkDeviceId ||
    runnableForkDevices[0]?.id ||
    (!conversation.sharedWithMe &&
    device &&
    (currentUserId
      ? isRunnableDevice(device, currentUserId)
      : !device.disconnectedAt && device.accessLevel !== 'read')
      ? device.id
      : '')

  async function handleFork() {
    if (!forkDeviceId || forkBusy) return
    setForkBusy(true)
    setForkError('')
    try {
      const forked = await forkConversation(conversation.id, forkDeviceId)
      onForked?.(forked)
    } catch (err) {
      setForkError(errorMessage(err))
    } finally {
      setForkBusy(false)
    }
  }
  async function handleBranchFromMessage() {
    if (!branchTargetDeviceId || forkBusy) return
    setForkBusy(true)
    setError('')
    try {
      const forked = await forkConversation(conversation.id, branchTargetDeviceId)
      onForked?.(forked)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setForkBusy(false)
    }
  }
  const [hiddenBusyId, setHiddenBusyId] = useState<string | null>(null)
  async function handleToggleMessageHidden(messageId: string, currentlyHidden: boolean) {
    if (hiddenBusyId) return
    setHiddenBusyId(messageId)
    setError('')
    try {
      const res = await setMessageHidden(conversation.id, messageId, !currentlyHidden)
      setMessages((prev) =>
        prev.map((m) =>
          m.id === messageId
            ? ({ ...m, hiddenFromContext: res.hiddenFromContext } as ChatMessage)
            : m,
        ),
      )
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setHiddenBusyId(null)
    }
  }
  const [assistantPickerOpen, setAssistantPickerOpen] = useState(false)
  const [assistants, setAssistants] = useState<SavedAssistant[]>([])
  const [assistantsLoading, setAssistantsLoading] = useState(false)
  const [assistantsError, setAssistantsError] = useState('')
  const [assistantCreateOpen, setAssistantCreateOpen] = useState(false)
  const [newAssistantName, setNewAssistantName] = useState('')
  const [newAssistantInstructions, setNewAssistantInstructions] = useState('')
  const [creatingAssistant, setCreatingAssistant] = useState(false)
  const [createAssistantError, setCreateAssistantError] = useState('')
  async function handleAssistantPickerOpenChange(next: boolean) {
    setAssistantPickerOpen(next)
    if (!next) {
      setAssistantCreateOpen(false)
      setCreateAssistantError('')
      return
    }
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
  function handleApplyAssistant(assistant: SavedAssistant) {
    const snippet = assistant.instructions.trim() || assistant.starterPrompts[0]?.trim() || ''
    if (snippet) {
      setInput((prev) => (prev.trim() ? `${prev.replace(/\s+$/, '')}\n\n${snippet}` : snippet))
    }
    setAssistantPickerOpen(false)
    setAssistantCreateOpen(false)
    requestAnimationFrame(() => composerRef.current?.focus())
  }
  async function handleCreateAssistant(applyImmediately: boolean) {
    if (creatingAssistant) return
    const trimmedName = newAssistantName.trim()
    const trimmedInstructions = newAssistantInstructions.trim()
    if (!trimmedName) {
      setCreateAssistantError('Give the assistant a name.')
      return
    }
    if (!trimmedInstructions) {
      setCreateAssistantError('Enter instructions to insert when using this assistant.')
      return
    }
    setCreatingAssistant(true)
    setCreateAssistantError('')
    try {
      const { assistant } = await createAssistant({
        name: trimmedName,
        instructions: trimmedInstructions,
      })
      setAssistants((prev) => [assistant, ...prev.filter((item) => item.id !== assistant.id)])
      setNewAssistantName('')
      setNewAssistantInstructions('')
      setAssistantCreateOpen(false)
      if (applyImmediately) {
        handleApplyAssistant(assistant)
      }
    } catch (err) {
      setCreateAssistantError(errorMessage(err))
    } finally {
      setCreatingAssistant(false)
    }
  }
  const [error, setError] = useState('')
  const [model, setModel] = useState<string | null>(conversation.model ?? null)
  const [providers, setProviders] = useState<DeviceProviders | null>(null)
  const [modelsLoading, setModelsLoading] = useState(false)
  const [modelBusy, setModelBusy] = useState(false)
  const [cwd, setCwd] = useState<string>(conversation.cwd ?? '')
  const [cwdBusy, setCwdBusy] = useState(false)
  const [folderPickerOpen, setFolderPickerOpen] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [planMode, setPlanMode] = useState<boolean>(conversation.planMode ?? false)
  const [planBusy, setPlanBusy] = useState(false)
  const [computerUse, setComputerUse] = useState<boolean>(conversation.computerUse ?? false)
  const [computerUseBusy, setComputerUseBusy] = useState(false)
  const [orgMcps, setOrgMcps] = useState<McpServer[]>([])
  const [enabledMcps, setEnabledMcps] = useState<string[] | null>(
    conversation.enabledMcpServers ?? null,
  )
  const [mcpPickerOpen, setMcpPickerOpen] = useState(false)
  const [mcpBusy, setMcpBusy] = useState(false)
  const [orgSkills, setOrgSkills] = useState<OrgSkill[]>([])
  const [orgPlugins, setOrgPlugins] = useState<OrgPlugin[]>([])
  const [skillSettings, setSkillSettings] = useState<UserOrgSkillSettings | null>(null)
  const [skillsPickerOpen, setSkillsPickerOpen] = useState(false)
  const [skillsBusy, setSkillsBusy] = useState(false)
  const [projectId, setProjectId] = useState<string | null>(conversation.projectId ?? null)
  const [projectBusy, setProjectBusy] = useState(false)
  const [filesOpen, setFilesOpen] = useState(false)
  const [gitOpen, setGitOpen] = useState(false)
  const [artifactsOpen, setArtifactsOpen] = useState(false)
  const sidePane = useResizablePane({
    storageKey: 'overseeker-pane-chat-side',
    defaultWidth: 384,
    minWidth: 260,
    maxWidth: 680,
    direction: 'right',
    maxViewportRatio: 0.55,
  })
  /** Message currently flashed by a search deep link. */
  const [highlightedId, setHighlightedId] = useState<string | null>(null)
  /** Prompts queued for an offline device (server-side; see docs/offline-queue.md). */
  const [queuedPrompts, setQueuedPrompts] = useState<QueuedPrompt[]>([])
  /** Queue id whose cancel request is in flight. */
  const [queueBusyId, setQueueBusyId] = useState<string | null>(null)
  /** Attachments uploaded for the next prompt (sent with it, then cleared). */
  const [pendingAttachments, setPendingAttachments] = useState<ChatAttachment[]>([])
  const [attachError, setAttachError] = useState('')
  const [attaching, setAttaching] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  /** Bump to reload the file tree and git status after a run finishes. */
  const [filesRefreshKey, setFilesRefreshKey] = useState(0)
  /** Run checkpoints for the timeline (see docs/checkpoints.md). */
  const [checkpoints, setCheckpoints] = useState<ConversationCheckpoint[]>([])
  /** Saved prompts available in this conversation (user + its project's). */
  const [availablePrompts, setAvailablePrompts] = useState<SavedPrompt[]>([])
  /** Highlighted row in the slash-command picker. */
  const [slashIndex, setSlashIndex] = useState(0)
  /** Draft text for which the user dismissed the slash picker with Escape. */
  const [slashDismissedFor, setSlashDismissedFor] = useState<string | null>(null)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)
  /** Checkpoint whose Rewind action is in its confirm step, if any. */
  const [confirmRewindId, setConfirmRewindId] = useState<string | null>(null)
  const [rewindBusy, setRewindBusy] = useState(false)
  /** Outcome of the most recent rewind, shown above the timeline end. */
  const [lastRewind, setLastRewind] = useState<RewindResult | null>(null)

  // Artifacts derived from assistant messages (docs/artifacts.md). The
  // in-flight streaming text is fed through the same pure detection so
  // the panel stays in sync while a reply streams in.
  const artifacts = useMemo(() => {
    const source =
      streamText.length > 0
        ? [
            ...messages,
            {
              id: 'streaming',
              conversationId: conversation.id,
              role: 'assistant' as const,
              content: streamText,
              createdAt: new Date().toISOString(),
            },
          ]
        : messages
    return extractArtifactsFromMessages(source)
  }, [messages, streamText, conversation.id])

  const closeStreamRef = useRef<(() => void) | null>(null)
  // Bumped by the conversation effect's cleanup: a send still in flight
  // across a conversation switch (or unmount) uses it to notice that the
  // cleanup already ran, so the subscription it creates afterwards does
  // not leak into the next conversation (C12).
  const streamGenerationRef = useRef(0)
  const streamTextRef = useRef('')
  const runningRef = useRef(false)
  const contextFetchGenRef = useRef(0)
  const bottomRef = useRef<HTMLDivElement | null>(null)

  // Load persisted history whenever the conversation changes.
  useEffect(() => {
    let cancelled = false
    contextFetchGenRef.current += 1
    const contextGen = contextFetchGenRef.current
    setMessages([])
    setStreamText('')
    setThinking('')
    setTools([])
    setPermission(null)
    setComputerApproval(null)
    setComputerApprovalNotice('')
    setUsage(null)
    setLastContext(null)
    setLiveContext(null)
    setCompacting(false)
    setPendingSwitch(null)
    setError('')
    setPlanMode(conversation.planMode ?? false)
    setEnabledMcps(conversation.enabledMcpServers ?? null)
    setMcpPickerOpen(false)
    setFilesOpen(false)
    setArtifactsOpen(false)
    streamTextRef.current = ''
    runningRef.current = false
    setRunning(false)

    const isEphemeral = conversation.ephemeral === true
    ;(isEphemeral ? listEphemeralMessages(conversation.id) : listMessages(conversation.id))
      .then((loaded) => {
        if (!cancelled) setMessages(loaded)
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err))
      })

    setQueuedPrompts([])
    setAvailablePrompts([])
    setSlashIndex(0)
    setSlashDismissedFor(null)
    setCheckpoints([])
    setConfirmRewindId(null)
    setLastRewind(null)
    if (isEphemeral) {
      return () => {
        cancelled = true
        streamGenerationRef.current += 1
        closeStreamRef.current?.()
        closeStreamRef.current = null
      }
    }

    // Queued prompts are server-side state fetched with the
    // conversation, so they survive a page reload. A failed load leaves
    // the list empty rather than erroring over the chat.
    listQueuedPrompts(conversation.id)
      .then((loaded) => {
        if (!cancelled) setQueuedPrompts(loaded)
      })
      .catch(() => {
        /* the queue list is best-effort UI, like checkpoints */
      })

    // Saved prompts for the slash-command picker (own user prompts plus
    // the conversation's project prompts). Best-effort like checkpoints:
    // a failed load just leaves the picker empty.
    listAvailablePrompts(conversation.id)
      .then((loaded) => {
        if (!cancelled) setAvailablePrompts(loaded)
      })
      .catch(() => {
        /* the prompt picker is best-effort UI */
      })

    listMcpServers()
      .then((loaded) => {
        // Disabled servers stay in the list (#71): one this chat has
        // switched on has to be visible, with the reason, or the member
        // can't switch it off and every run refuses.
        if (!cancelled) setOrgMcps(loaded)
      })
      .catch(() => {
        /* org MCP list is best-effort UI */
      })

    // The meter's recorded reading. Best-effort like checkpoints: a
    // failed load leaves the meter saying it has no run yet rather
    // than erroring over the chat, and a live run's readings outrank
    // it anyway.
    getConversationContext(conversation.id)
      .then((loaded) => {
        if (!cancelled && contextFetchGenRef.current === contextGen) setLastContext(loaded)
      })
      .catch(() => {
        /* the meter is best-effort UI */
      })

    // Checkpoints are auxiliary timeline entries: a failed load just
    // leaves the transcript without them, never an error over the chat.
    listCheckpoints(conversation.id)
      .then((loaded) => {
        if (!cancelled) setCheckpoints(loaded)
      })
      .catch(() => {
        /* checkpoints are best-effort UI */
      })

    return () => {
      cancelled = true
      streamGenerationRef.current += 1
      closeStreamRef.current?.()
      closeStreamRef.current = null
    }
  }, [conversation.id])

  // Models for this conversation's device, for the header picker. A stored
  // model that the device no longer offers still shows as the current value;
  // the next run fails fast with the reason instead of silently switching.
  useEffect(() => {
    if (conversation.harness !== 'opencode' || !conversation.deviceId) {
      setProviders(null)
      setModelsLoading(false)
      return
    }
    let cancelled = false
    setModelsLoading(true)
    getDeviceProviders(conversation.deviceId)
      .then((listed) => {
        if (!cancelled) setProviders(listed)
      })
      .catch(() => {
        if (!cancelled) setProviders(null)
      })
      .finally(() => {
        if (!cancelled) setModelsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [conversation.id, conversation.deviceId, conversation.harness])

  // Keep the picker's value in step when the parent hands over a different
  // conversation (or the model changed elsewhere).
  useEffect(() => {
    setModel(conversation.model ?? null)
  }, [conversation.id, conversation.model])

  // Same for the working directory input.
  useEffect(() => {
    setCwd(conversation.cwd ?? '')
  }, [conversation.id, conversation.cwd])

  // Same for plan mode.
  useEffect(() => {
    setPlanMode(conversation.planMode ?? false)
  }, [conversation.id, conversation.planMode])

  // Same for the project picker.
  useEffect(() => {
    setProjectId(conversation.projectId ?? null)
  }, [conversation.id, conversation.projectId])

  /**
   * Move the conversation to another project (or out of its project).
   * PATCHes the conversation; the project's instructions and files apply
   * from the next run, like the model picker. A rejected value restores
   * the previous one and shows the reason.
   */
  async function handleProjectChange(next: string) {
    if (projectBusy || running) return
    const previous = projectId
    const nextProjectId = next.length > 0 ? next : null
    if (nextProjectId === previous) return
    setProjectBusy(true)
    setProjectId(nextProjectId)
    try {
      const updated = await updateConversation(conversation.id, { projectId: nextProjectId })
      setProjectId(updated.projectId ?? null)
      onProjectChanged?.(updated.projectId ?? null)
    } catch (err) {
      setProjectId(previous)
      setError(errorMessage(err))
    } finally {
      setProjectBusy(false)
    }
  }

  async function handleModelChange(next: string) {
    if (modelBusy || running) return
    const nextModel = next.length > 0 ? next : null
    if (nextModel === model) return
    // Ask before a switch the last run wouldn't have fit, and only on
    // certainty — the helper owns that truth table, and unknowns never
    // warn. The dialog is a question, not a gate: "Switch anyway"
    // applies exactly this change.
    const targetId = nextModel ?? providers?.defaultModel ?? null
    const target = (providers?.providers ?? [])
      .flatMap((provider) => provider.models)
      .find((candidate) => candidate.id === targetId)
    const warning = modelSwitchWarning(liveContext?.used ?? lastContext?.used, target)
    if (warning) {
      setPendingSwitch({ next: nextModel, warning })
      return
    }
    await applyModelChange(nextModel)
  }

  async function applyModelChange(nextModel: string | null) {
    const previous = model
    setModelBusy(true)
    setModel(nextModel)
    try {
      const updated = await updateConversation(conversation.id, { model: nextModel })
      setModel(updated.model ?? null)
      onModelChanged?.(updated.model ?? null)
    } catch (err) {
      setModel(previous)
      setError(errorMessage(err))
    } finally {
      setModelBusy(false)
    }
  }

  /**
   * Commit the working-directory input (blur or Enter). A blank value clears
   * back to the device user's home. The server verifies the directory exists
   * on the device; a rejected value restores the previous one and shows the
   * reason. Applies from the next run, like the model picker.
   */
  /**
   * Toggle plan mode (PATCHes the conversation; applies from the next run,
   * like the model picker). A rejected value restores the previous one and
   * shows the reason.
   */
  async function handlePlanModeChange(next: boolean) {
    if (planBusy || running) return
    const previous = planMode
    if (next === previous) return
    setPlanBusy(true)
    setPlanMode(next)
    try {
      const updated = await updateConversation(conversation.id, { planMode: next })
      setPlanMode(updated.planMode ?? false)
      onPlanModeChanged?.(updated.planMode ?? false)
    } catch (err) {
      setPlanMode(previous)
      setError(errorMessage(err))
    } finally {
      setPlanBusy(false)
    }
  }

  async function handleToggleMcpServer(serverName: string) {
    if (mcpBusy || running || conversation.ephemeral) return
    const allNames = orgMcps.map((s) => s.name)
    // Opt-in by default (#1): null/unset means no org MCPs are active.
    const currentSet = new Set(enabledMcps ?? [])
    const enabling = !currentSet.has(serverName)
    if (enabling) currentSet.add(serverName)
    else currentSet.delete(serverName)
    const nextList = allNames.filter((name) => currentSet.has(name))
    const prev = enabledMcps
    setMcpBusy(true)
    setEnabledMcps(nextList)
    try {
      const updated = await updateConversation(conversation.id, {
        enabledMcpServers: nextList,
        // Name the toggle: this tab's list may predate an admin
        // repointing some other server, and only the server just
        // clicked may gain a fresh consent from this write.
        mcpConsentChange: { name: serverName, enabled: enabling },
      })
      const saved = updated.enabledMcpServers ?? []
      setEnabledMcps(saved)
      onEnabledMcpServersChanged?.(saved)
    } catch (err) {
      setEnabledMcps(prev)
      setError(errorMessage(err))
    } finally {
      setMcpBusy(false)
    }
  }

  useEffect(() => {
    let active = true
    Promise.all([
      listOrgSkills().catch(() => [] as OrgSkill[]),
      // Plugin rules are half of what the opt-out controls, so an org
      // with rules and no skills still needs the picker (#47).
      listOrgPlugins().catch(() => [] as OrgPlugin[]),
      getUserOrgSkillSettings().catch(() => null),
    ]).then(([skills, plugins, settings]) => {
      if (!active) return
      setOrgSkills(skills.filter((s) => s.enabled))
      setOrgPlugins(plugins.filter((pl) => pl.enabled && pl.rulesMarkdown.trim().length > 0))
      if (settings) setSkillSettings(settings)
    })
    return () => {
      active = false
    }
  }, [conversation.orgId])

  async function handleToggleOrgSkillsAll() {
    if (skillsBusy || running || !skillSettings) return
    const prev = skillSettings
    const nextEnabled = !skillSettings.enabled
    setSkillsBusy(true)
    setSkillSettings({ ...skillSettings, enabled: nextEnabled })
    try {
      const saved = await updateUserOrgSkillSettings({ enabled: nextEnabled })
      setSkillSettings(saved)
    } catch (err) {
      setSkillSettings(prev)
      setError(errorMessage(err))
    } finally {
      setSkillsBusy(false)
    }
  }

  async function handleToggleOrgSkillSlug(slug: string) {
    if (skillsBusy || running || !skillSettings) return
    const prev = skillSettings
    const disabled = new Set(skillSettings.disabledSlugs)
    if (disabled.has(slug)) disabled.delete(slug)
    else disabled.add(slug)
    const nextSlugs = [...disabled]
    setSkillsBusy(true)
    setSkillSettings({ ...skillSettings, disabledSlugs: nextSlugs })
    try {
      const saved = await updateUserOrgSkillSettings({ disabledSlugs: nextSlugs })
      setSkillSettings(saved)
    } catch (err) {
      setSkillSettings(prev)
      setError(errorMessage(err))
    } finally {
      setSkillsBusy(false)
    }
  }

  async function handleComputerUseChange(next: boolean) {
    // Off works mid-run and means it now: the server revokes the run's
    // grant, which answers any waiting approval card with "no". On stays
    // a next-run setting, because a running agent shouldn't gain a
    // desktop halfway through a turn nobody set up that way.
    if (computerUseBusy || (running && next)) return
    const previous = computerUse
    if (next === previous) return
    setComputerUseBusy(true)
    setComputerUse(next)
    try {
      const updated = await updateConversation(conversation.id, { computerUse: next })
      const enabled = updated.computerUse ?? false
      setComputerUse(enabled)
      onComputerUseChanged?.(enabled)
      if (enabled) onOpenDesktop?.()
    } catch (err) {
      setComputerUse(previous)
      setError(errorMessage(err))
    } finally {
      setComputerUseBusy(false)
    }
  }

  async function handleCwdCommit() {
    if (cwdBusy || running) return
    const previous = conversation.cwd ?? ''
    const next = cwd.trim()
    if (next === previous) return
    setCwdBusy(true)
    try {
      const updated = await updateConversation(conversation.id, {
        cwd: next.length > 0 ? next : null,
      })
      setCwd(updated.cwd ?? '')
      onCwdChanged?.(updated.cwd ?? null)
    } catch (err) {
      setCwd(previous)
      setError(errorMessage(err))
    } finally {
      setCwdBusy(false)
    }
  }

  // Keep the transcript pinned to the bottom while content streams in.
  // Skipped while a search deep link is pending: the highlight effect
  // below owns the scroll position until it has landed on the message.
  useEffect(() => {
    if (highlightMessageId) return
    bottomRef.current?.scrollIntoView({ block: 'end' })
  }, [messages, streamText, thinking, tools, permission, computerApproval, highlightMessageId])

  // Search deep link: once the history containing the target message has
  // loaded, scroll it into view, flash it, and hand the scroll back.
  useEffect(() => {
    if (!highlightMessageId || messages.length === 0) return
    const element = document.getElementById(`message-${highlightMessageId}`)
    if (!element) return
    element.scrollIntoView({ block: 'center' })
    setHighlightedId(highlightMessageId)
    onHighlightConsumed?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highlightMessageId, messages])

  async function reloadMessages() {
    try {
      const loaded = await listMessages(conversation.id)
      setMessages(loaded)
    } catch {
      /* keep optimistic messages if reload fails */
    }
  }

  async function reloadQueuedPrompts() {
    try {
      setQueuedPrompts(await listQueuedPrompts(conversation.id))
    } catch {
      /* keep the current queue entries if reload fails */
    }
  }

  /** Cancel one queued prompt; the server removes it and we drop it locally. */
  async function handleCancelQueued(item: QueuedPrompt) {
    if (queueBusyId) return
    setQueueBusyId(item.id)
    try {
      await cancelQueuedPrompt(conversation.id, item.id)
      setQueuedPrompts((current) => current.filter((entry) => entry.id !== item.id))
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setQueueBusyId(null)
    }
  }

  async function reloadCheckpoints() {
    try {
      setCheckpoints(await listCheckpoints(conversation.id))
    } catch {
      /* keep the current checkpoint entries if reload fails */
    }
  }

  /**
   * Rewind to a checkpoint (second step of the two-step confirm): the
   * server restores pre-images, removes files the undone runs created,
   * and flags the undone messages; the result — including every file it
   * could NOT restore — is shown verbatim, then the transcript reloads.
   */
  async function handleRewind(checkpointId: string) {
    if (rewindBusy || runningRef.current) return
    setRewindBusy(true)
    setError('')
    try {
      const result = await rewindCheckpoint(conversation.id, checkpointId)
      setLastRewind(result)
      setConfirmRewindId(null)
      await reloadMessages()
      await reloadCheckpoints()
      setFilesRefreshKey((key) => key + 1)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setRewindBusy(false)
    }
  }

  function finishRun() {
    if (!runningRef.current) return
    runningRef.current = false
    setRunning(false)
    closeStreamRef.current?.()
    closeStreamRef.current = null

    const streamed = streamTextRef.current
    if (streamed.trim().length > 0) {
      setMessages((current) => [
        ...current,
        {
          id: `local-assistant-${Date.now()}`,
          conversationId: conversation.id,
          role: 'assistant',
          content: streamed,
          createdAt: new Date().toISOString(),
        },
      ])
    }
    streamTextRef.current = ''
    setStreamText('')
    setCompacting(false)
    void reloadMessages()
    if (!conversation.ephemeral) {
      // The recorded reading replaces the live one, so the meter
      // shows what the hub actually kept — including "unknown" when
      // the agent reported tokens but no context. Guarded by generation
      // so a slow post-run fetch can never clobber a newer run's readings.
      const contextGen = contextFetchGenRef.current
      getConversationContext(conversation.id)
        .then((loaded) => {
          if (contextFetchGenRef.current !== contextGen) return
          setLastContext(loaded)
          setLiveContext(null)
        })
        .catch(() => {
          /* keep the live reading if the reload fails */
        })
    }
    void reloadCheckpoints()
    void reloadQueuedPrompts()
    setFilesRefreshKey((key) => key + 1)
    onRunFinished()
  }

  function handleEvent(event: StreamEvent) {
    switch (event.type) {
      case 'message.delta':
        streamTextRef.current += event.text
        setStreamText(streamTextRef.current)
        break
      case 'thinking.delta':
        setThinking((current) => current + event.text)
        break
      case 'tool.call':
        setTools((current) => [
          ...current,
          { id: event.id, name: event.name, args: event.args },
        ])
        break
      case 'tool.result':
        setTools((current) =>
          current.map((tool) =>
            tool.id === event.id ? { ...tool, ok: event.ok, result: event.result } : tool,
          ),
        )
        break
      case 'permission.request':
        setPermission({ id: event.id, tool: event.tool, options: event.options, args: event.args })
        break
      case 'computer_use.approval_request':
        setComputerApprovalNotice('')
        setComputerApproval(event)
        break
      case 'computer_use.approval_resolved':
        // One event for every ending, so a card answered in another tab,
        // from a notification, or by the timeout comes down here too —
        // and a replayed buffer doesn't resurrect it.
        setComputerApproval((current) => (current?.id === event.id ? null : current))
        setComputerApprovalNotice(computerApprovalResolvedText(event))
        break
      case 'context':
        setLiveContext({ used: event.used, size: event.size })
        break
      case 'compaction':
        // Live indicator only. The durable note is a system message
        // the hub wrote, and it arrives with the transcript reload —
        // rendering the event as well would say it twice.
        setCompacting(event.status === 'in_progress')
        break
      case 'usage':
        setUsage(event.usage)
        if (event.usage.contextUsed > 0) {
          setLiveContext({ used: event.usage.contextUsed, size: event.usage.contextSize })
        }
        break
      case 'done':
        setComputerApproval(null)
        finishRun()
        break
      case 'error':
        setError(event.message)
        finishRun()
        break
    }
  }

  async function handleAttachFiles(files: FileList | File[] | null) {
    if (!files || files.length === 0 || attaching || conversation.ephemeral) return
    setAttaching(true)
    setAttachError('')
    try {
      for (const file of Array.from(files)) {
        const attachment = await uploadAttachment(conversation.id, file)
        setPendingAttachments((current) => [...current, attachment])
      }
    } catch (err: unknown) {
      setAttachError(errorMessage(err))
    } finally {
      setAttaching(false)
    }
  }

  function handleComposerPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (running || attaching || conversation.ephemeral || conversation.archivedAt) return
    const items = event.clipboardData?.items
    if (!items || items.length === 0) return
    const files: File[] = []
    for (const item of Array.from(items)) {
      if (item.kind === 'file') {
        const file = item.getAsFile()
        if (file) files.push(file)
      }
    }
    if (files.length > 0) {
      event.preventDefault()
      void handleAttachFiles(files)
    }
  }

  function handleComposerDragOver(event: DragEvent<HTMLFormElement>) {
    if (running || attaching || conversation.ephemeral || conversation.archivedAt) return
    if (event.dataTransfer?.types.includes('Files')) {
      event.preventDefault()
      if (!dragOver) setDragOver(true)
    }
  }

  function handleComposerDragLeave(event: DragEvent<HTMLFormElement>) {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
    setDragOver(false)
  }

  function handleComposerDrop(event: DragEvent<HTMLFormElement>) {
    setDragOver(false)
    if (running || attaching || conversation.ephemeral || conversation.archivedAt) return
    const files = event.dataTransfer?.files
    if (files && files.length > 0) {
      event.preventDefault()
      void handleAttachFiles(files)
    }
  }

  async function handleEditUserMessage(messageId: string) {
    if (running || conversation.ephemeral || conversation.sharedWithMe || conversation.archivedAt) return
    setError('')
    try {
      const result = await truncateConversationMessages(conversation.id, messageId)
      const idx = messages.findIndex((m) => m.id === messageId)
      if (idx >= 0) setMessages((current) => current.slice(0, idx))
      setInput(result.restoredText)
      if (result.restoredAttachments && result.restoredAttachments.length > 0) {
        setPendingAttachments(result.restoredAttachments)
      }
      void reloadCheckpoints()
      composerRef.current?.focus()
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  async function handleRegenerateAssistantMessage(assistantIndex: number) {
    if (running || conversation.ephemeral || conversation.sharedWithMe || conversation.archivedAt) return
    let userMsg: ChatMessage | null = null
    for (let i = assistantIndex - 1; i >= 0; i -= 1) {
      const candidate = messages[i]
      if (candidate && candidate.role === 'user' && !candidate.rewound) {
        userMsg = candidate
        break
      }
    }
    if (!userMsg) return
    setError('')
    try {
      // One server request that validates the run before it deletes
      // anything (#57). Truncating first and sending second meant a
      // quota or device refusal arrived after the answer was already
      // gone, and the send helper swallowed it without putting the
      // prompt or the history back. A refusal now changes nothing,
      // here or on the hub, so the error is the whole outcome.
      const result = await regenerateConversationMessage(conversation.id, userMsg.id)
      const userIdx = messages.findIndex((m) => m.id === userMsg!.id)
      if (userIdx >= 0) setMessages((current) => current.slice(0, userIdx))
      void reloadCheckpoints()
      await submitPromptText(result.restoredText, result.restoredAttachments ?? [], {
        alreadyStarted: true,
      })
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  async function handleCwdPick(pickedPath: string) {
    setFolderPickerOpen(false)
    setCwd(pickedPath)
    if (cwdBusy || running) return
    setCwdBusy(true)
    try {
      const updated = await updateConversation(conversation.id, { cwd: pickedPath })
      setCwd(updated.cwd ?? pickedPath)
      onCwdChanged?.(updated.cwd ?? pickedPath)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setCwdBusy(false)
    }
  }

  async function handleRemovePendingAttachment(attachment: ChatAttachment) {
    try {
      await deleteAttachment(conversation.id, attachment.id)
    } catch (err: unknown) {
      // The chip still leaves the pending list: the row is inert until it is
      // referenced by a sent message, and the error explains the delete.
      setAttachError(errorMessage(err))
    }
    setPendingAttachments((current) => current.filter((entry) => entry.id !== attachment.id))
  }

  // Consume a desktop screenshot-to-chat handoff (`?screenshot=<id>` or
  // `overseeker:screenshot` CustomEvent) straight into composer attachments (NEW-23).
  const consumedScreenshotRef = useRef<string | null>(null)
  const onScreenshotConsumedRef = useRef(onPendingScreenshotConsumed)
  onScreenshotConsumedRef.current = onPendingScreenshotConsumed

  useEffect(() => {
    if (!pendingScreenshotId || conversation.ephemeral || conversation.sharedWithMe) return
    if (consumedScreenshotRef.current === pendingScreenshotId) return
    consumedScreenshotRef.current = pendingScreenshotId
    let cancelled = false
    setAttaching(true)
    setAttachError('')
    consumePendingScreenshot(pendingScreenshotId)
      .then((file) => uploadAttachment(conversation.id, file))
      .then((uploaded) => {
        if (!cancelled) {
          setPendingAttachments((current) => [...current, uploaded])
          composerRef.current?.focus()
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) setAttachError(errorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setAttaching(false)
        onScreenshotConsumedRef.current?.()
      })
    return () => {
      cancelled = true
    }
  }, [pendingScreenshotId, conversation.id, conversation.ephemeral, conversation.sharedWithMe])

  async function handleCaptureScreen() {
    if (running || attaching || conversation.ephemeral) return
    const mediaDevices = navigator.mediaDevices
    if (!mediaDevices || typeof mediaDevices.getDisplayMedia !== 'function') {
      setAttachError('Screen capture is not supported in this browser. Use Cmd+Shift+S in the desktop app.')
      return
    }
    setAttachError('')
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
      const uploaded = await uploadAttachment(conversation.id, file)
      setPendingAttachments((current) => [...current, uploaded])
      composerRef.current?.focus()
    } catch (err: unknown) {
      if (!(err instanceof DOMException && err.name === 'NotAllowedError')) {
        setAttachError(errorMessage(err))
      }
    } finally {
      if (stream) {
        for (const track of stream.getTracks()) track.stop()
      }
      setAttaching(false)
    }
  }

  async function handleSend(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const text = input.trim()
    const attachments = pendingAttachments
    if ((!text && attachments.length === 0) || runningRef.current) return
    setInput('')
    setPendingAttachments([])
    await submitPromptText(text, attachments)
  }

  async function submitPromptText(
    text: string,
    attachments: ChatAttachment[],
    options: { alreadyStarted?: boolean } = {},
  ) {
    if ((!text && attachments.length === 0) || runningRef.current) return

    setError('')
    setThinking('')
    setTools([])
    setPermission(null)
    setComputerApproval(null)
    setComputerApprovalNotice('')
    setUsage(null)
    // Clear the previous run's live reading immediately (including in
    // ephemeral chats) and advance the context-fetch generation so a
    // slow post-run fetch from an earlier run can never clobber this one.
    contextFetchGenRef.current += 1
    setLiveContext(null)
    setStreamText('')
    streamTextRef.current = ''
    const optimisticId = `local-user-${Date.now()}`
    setMessages((current) => [
      ...current,
      {
        id: optimisticId,
        conversationId: conversation.id,
        role: 'user',
        content: text,
        ...(attachments.length > 0 ? { attachments } : {}),
        createdAt: new Date().toISOString(),
      },
    ])

    runningRef.current = true
    setRunning(true)
    const sendGeneration = streamGenerationRef.current
    try {
      if (options.alreadyStarted) {
        // Regenerate already started the run on the server (#57); the
        // stream replays whatever it buffered in the meantime.
      } else if (conversation.ephemeral) {
        await sendEphemeralPrompt(conversation.id, text)
      } else {
        const result = await sendPrompt(
          conversation.id,
          text,
          attachments.map((attachment) => attachment.id),
        )
        if (result.queued) {
          // The device is down and the prompt was queued server-side (not
          // an error): drop the optimistic message — the queued item
          // renders in its place — and do not start a run stream.
          runningRef.current = false
          setRunning(false)
          setMessages((current) => current.filter((message) => message.id !== optimisticId))
          if (result.queuedPrompt) {
            const queuedPrompt = result.queuedPrompt
            setQueuedPrompts((current) => [...current, queuedPrompt])
          } else {
            void reloadQueuedPrompts()
          }
          return
        }
      }
    } catch (err) {
      setError(errorMessage(err))
      runningRef.current = false
      setRunning(false)
      return
    }

    closeStreamRef.current?.()
    const subscribe = conversation.ephemeral ? subscribeEphemeralEvents : subscribeEvents
    const closeStream = subscribe(conversation.id, handleEvent, (err) => {
      setError(errorMessage(err))
      finishRun()
    })
    if (streamGenerationRef.current !== sendGeneration) {
      // The conversation changed (or the component unmounted) while the
      // send was in flight: the effect cleanup already ran and found no
      // subscription to close. Close this one instead of leaking a live
      // stream — and its state updates — into the next conversation.
      closeStream()
      return
    }
    closeStreamRef.current = closeStream
  }

  async function handleStop() {
    if (!runningRef.current) return
    try {
      if (conversation.ephemeral) await cancelEphemeralRun(conversation.id)
      else await cancelRun(conversation.id)
    } catch (err) {
      // A 404 means the run already ended, which is what the user wanted anyway.
      if (!(err instanceof ApiError && err.status === 404)) setError(errorMessage(err))
    }
    finishRun()
  }

  async function handlePermission(optionId: string) {
    const request = permission
    if (!request) return
    setPermission(null)
    try {
      if (conversation.ephemeral) {
        await respondEphemeralPermission(conversation.id, request.id, optionId)
      } else {
        await respondPermission(conversation.id, request.id, optionId)
      }
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  async function handleComputerApproval(optionId: string) {
    const request = computerApproval
    if (!request || conversation.sharedWithMe) return
    setComputerApproval(null)
    try {
      // The same creator-only permission route the harness's cards use;
      // the server checks its computer-use registry first. The resolved
      // event that follows is what clears the card in every other tab.
      await respondPermission(conversation.id, request.id, optionId)
    } catch (err) {
      // Put it back: a failed answer isn't an answer, and the run is
      // still waiting on this card unless it timed out in the meantime,
      // in which case the resolved event takes it down again.
      setComputerApproval(request)
      setError(errorMessage(err))
    }
  }

  /**
   * Answer an edit permission request from its diff: Accept answers the
   * agent's allow-once option (the agent then applies the edit itself),
   * Reject answers its reject option (the agent never executes, so the file
   * is unchanged), and Always allow answers the always option when the
   * agent offered one.
   */
  async function handleDiffDecision(kind: 'accept' | 'reject' | 'always') {
    const request = permission
    if (!request) return
    const option =
      kind === 'accept'
        ? pickAllowOnceOption(request.options)
        : kind === 'reject'
          ? pickRejectOption(request.options)
          : pickAlwaysOption(request.options)
    if (!option) {
      setError('No matching permission option was offered for this request.')
      return
    }
    await handlePermission(option.id)
  }

  // Slash-command picker (docs/prompt-library.md): the picker is open
  // while the whole composer draft is `/` plus name characters (the `/`
  // must be the first character; any space or other text closes it) and
  // the user has not dismissed this exact draft with Escape.
  const slashQuery = slashCommandQuery(input)
  const slashMatches = slashQuery === null ? [] : filterSavedPrompts(availablePrompts, slashQuery)
  const slashOpen = slashQuery !== null && slashMatches.length > 0 && slashDismissedFor !== input
  const slashActive = slashMatches[Math.min(slashIndex, Math.max(0, slashMatches.length - 1))]

  const [atIndex, setAtIndex] = useState(0)
  const [atDismissedFor, setAtDismissedFor] = useState('')
  const atMatch = /(?:^|\s)@([a-zA-Z0-9_-]*)$/.exec(input)
  const atQuery = atMatch ? (atMatch[1] ?? '').toLowerCase() : null
  const atMatches =
    atQuery === null || slashOpen
      ? []
      : orgSkills
          .filter(
            (skill) =>
              atQuery.length === 0 ||
              skill.slug.toLowerCase().includes(atQuery) ||
              skill.name.toLowerCase().includes(atQuery),
          )
          .slice(0, 8)
  const atOpen = atQuery !== null && atMatches.length > 0 && atDismissedFor !== input
  const atActive = atMatches[Math.min(atIndex, Math.max(0, atMatches.length - 1))]

  function selectAtSkill(skill: OrgSkill) {
    if (!atMatch) return
    const matchText = atMatch[0]
    const atPos = input.length - matchText.length + matchText.indexOf('@')
    const next = `${input.slice(0, atPos)}@${skill.slug} `
    setInput(next)
    setAtIndex(0)
    setAtDismissedFor('')
    requestAnimationFrame(() => composerRef.current?.focus())
  }

  useEffect(() => {
    setSlashIndex(0)
  }, [slashQuery])

  /**
   * Insert a saved prompt's body into the composer, replacing the slash
   * draft. When the body contains `{{variable}}` placeholders the first
   * one is selected in the textarea so the user can type over it; the
   * rest stay in place to be filled the same way (Tab/click to them).
   * Sending afterwards is an ordinary send.
   */
  function selectSavedPrompt(prompt: SavedPrompt) {
    setInput(prompt.body)
    setSlashIndex(0)
    const placeholder = firstPromptPlaceholder(prompt.body)
    requestAnimationFrame(() => {
      const textarea = composerRef.current
      if (!textarea) return
      textarea.focus()
      if (placeholder) textarea.setSelectionRange(placeholder.start, placeholder.end)
    })
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (slashOpen && slashMatches.length > 0) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const delta = event.key === 'ArrowDown' ? 1 : -1
        setSlashIndex((current) => (current + delta + slashMatches.length) % slashMatches.length)
        return
      }
      if ((event.key === 'Enter' || event.key === 'Tab') && slashActive) {
        event.preventDefault()
        selectSavedPrompt(slashActive)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setSlashDismissedFor(input)
        return
      }
    }
    if (atOpen && atMatches.length > 0) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const delta = event.key === 'ArrowDown' ? 1 : -1
        setAtIndex((current) => (current + delta + atMatches.length) % atMatches.length)
        return
      }
      if ((event.key === 'Enter' || event.key === 'Tab') && atActive) {
        event.preventDefault()
        selectAtSkill(atActive)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setAtDismissedFor(input)
        return
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      event.currentTarget.form?.requestSubmit()
    }
  }

  // Checkpoint timeline placement: each checkpoint renders right after
  // the user message that started its run; checkpoints whose anchor is
  // not in the loaded history (e.g. an optimistic local message) render
  // at the end of the transcript instead.
  const messageIds = new Set(messages.map((message) => message.id))
  const checkpointsAfter = new Map<string, ConversationCheckpoint[]>()
  const trailingCheckpoints: ConversationCheckpoint[] = []
  for (const checkpoint of checkpoints) {
    if (checkpoint.userMessageId && messageIds.has(checkpoint.userMessageId)) {
      const list = checkpointsAfter.get(checkpoint.userMessageId) ?? []
      list.push(checkpoint)
      checkpointsAfter.set(checkpoint.userMessageId, list)
    } else {
      trailingCheckpoints.push(checkpoint)
    }
  }
  const renderCheckpoint = (checkpoint: ConversationCheckpoint) => (
    <CheckpointEntry
      key={checkpoint.id}
      checkpoint={checkpoint}
      running={running}
      confirming={confirmRewindId === checkpoint.id}
      busy={rewindBusy}
      onAsk={() => setConfirmRewindId(checkpoint.id)}
      onCancel={() => setConfirmRewindId(null)}
      onConfirm={() => void handleRewind(checkpoint.id)}
    />
  )

  // What the MCP picker can honestly offer for this chat (#50/#71).
  // A device run loads whatever that device's own sync delivered, the
  // hub attaches nothing in plan mode, and a server the hub won't run
  // hub-locally says why instead of quietly not being there.
  const mcpRemoteDevice = device?.kind === 'open-terminal'
  const visibleMcps = orgMcps.filter(
    (srv) => srv.enabled || (enabledMcps ?? []).includes(srv.name),
  )
  const mcpCountable = visibleMcps.filter((srv) => srv.enabled)
  // A live opt-in whose definition is gone. Deleting through the API
  // tombstones consents, so this is a row written around it, but the
  // run still refuses on it by name -- and without a row here the
  // member had no way to switch off the thing blocking their chat.
  const deletedMcps = (enabledMcps ?? []).filter(
    (name) => !orgMcps.some((srv) => srv.name === name),
  )
  const orgSkillItems = [
    ...orgSkills.map((skill) => ({
      slug: skill.slug,
      label: skill.name,
      title: skill.description || skill.name,
      kind: 'skill' as const,
    })),
    ...orgPlugins
      .filter((plugin) => !orgSkills.some((skill) => skill.slug === plugin.slug))
      .map((plugin) => ({
        slug: plugin.slug,
        label: plugin.name,
        title: plugin.description || `${plugin.name} plugin rules`,
        kind: 'plugin rules' as const,
      })),
  ]

  // The context meter and the chosen model's facts. The denominator
  // has to belong to the model the recorded run used, not the one
  // now chosen, so the lookup follows the reading.
  const allModels = (providers?.providers ?? []).flatMap((provider) => provider.models)
  const chosenModel = allModels.find(
    (candidate) => candidate.id === (model ?? providers?.defaultModel),
  )
  const formatMeterTimestamp = (iso: string): string => {
    const date = new Date(iso)
    if (Number.isNaN(date.getTime())) return iso
    return date.toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    })
  }
  const meter = liveContext
    ? contextMeterReading({
        last: {
          used: liveContext.used,
          size: liveContext.size ?? null,
          model,
          recordedAt: null,
        },
        served: chosenModel?.context?.served,
        currentModel: model,
        subject: running ? 'This run' : 'Last reported run',
      })
    : contextMeterReading({
        last: lastContext,
        served: allModels.find((candidate) => candidate.id === lastContext?.model)?.context
          ?.served,
        currentModel: model,
        formatTimestamp: formatMeterTimestamp,
      })


  return (
    <div className="chat">
      {mcpPickerOpen && !conversation.ephemeral && visibleMcps.length + deletedMcps.length > 0 ? (
        <div className="archived-banner chat-picker-strip">
          <strong className="small">Active MCPs (opt-in):</strong>
          {planMode ? (
            <span className="muted small" role="note">
              Plan mode is on, so the hub attaches no MCP server of its own, and it stops the run
              if the agent reaches for a tool that isn&apos;t a read or search tool. It can&apos;t
              promise more than that on a device: OpenCode there may still start a server from its
              own config, and if that device lets tools run without asking, a call can begin
              before the hub hears about it. Take a server off the device&apos;s selection if it
              shouldn&apos;t start there at all.
            </span>
          ) : mcpRemoteDevice ? (
            <span className="muted small" role="note">
              This chat runs on {device?.name ?? 'a device'}, so it uses the MCP servers synced to
              that device rather than these checkboxes. Choose them in Settings → Org MCP Servers,
              where each device has its own selection.
            </span>
          ) : null}
          {visibleMcps.map((srv) => {
            const active = (enabledMcps ?? []).includes(srv.name)
            const target =
              srv.type === 'local'
                ? (srv.command ?? []).join(' ')
                : (srv.url ?? '')
            // The hub's policy only governs hub-local runs; on a device
            // the note above already explains where the choice lives.
            const unavailable = mcpRemoteDevice ? undefined : srv.hubLocalUnavailableReason
            return (
              <label
                key={srv.name}
                className="plan-toggle"
                title={unavailable ?? `${srv.type}${target ? `: ${target}` : ''}`}
              >
                <input
                  type="checkbox"
                  checked={active}
                  disabled={
                    mcpBusy ||
                    running ||
                    mcpRemoteDevice ||
                    conversation.harness !== 'opencode' ||
                    (Boolean(unavailable) && !active)
                  }
                  onChange={() => void handleToggleMcpServer(srv.name)}
                />
                <span>
                  {srv.name}{' '}
                  <span className="muted small">
                    ({srv.type}
                    {target ? ` · ${target.length > 36 ? `${target.slice(0, 36)}…` : target}` : ''})
                  </span>
                  {unavailable ? (
                    <Tag tone="warn" className="chat-inline-tag">
                      unavailable — {unavailable}
                      {active ? '; switch it off to run this chat' : ''}
                    </Tag>
                  ) : null}
                </span>
              </label>
            )
          })}
          {deletedMcps.map((name) => (
            <label key={name} className="plan-toggle" title="This server's definition was deleted">
              <input
                type="checkbox"
                checked
                disabled={mcpBusy || running || conversation.harness !== 'opencode'}
                onChange={() => void handleToggleMcpServer(name)}
              />
              <span>
                {name}
                <Tag tone="warn" className="chat-inline-tag">
                  definition deleted; switch it off to run this chat
                </Tag>
              </span>
            </label>
          ))}
        </div>
      ) : null}
      {skillsPickerOpen && orgSkillItems.length > 0 && skillSettings ? (
        <div className="archived-banner chat-picker-strip">
          <label className="plan-toggle">
            <input
              type="checkbox"
              checked={skillSettings.enabled}
              disabled={skillsBusy || running}
              onChange={() => void handleToggleOrgSkillsAll()}
            />
            <strong className="small">Org skills &amp; plugin rules active</strong>
          </label>
          {orgSkillItems.map((item) => {
            const checked =
              skillSettings.enabled && !skillSettings.disabledSlugs.includes(item.slug)
            return (
              <label key={item.slug} className="plan-toggle" title={item.title}>
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={skillsBusy || running || !skillSettings.enabled}
                  onChange={() => void handleToggleOrgSkillSlug(item.slug)}
                />
                <span>
                  {item.label} <span className="muted small">({item.kind})</span>
                </span>
              </label>
            )
          })}
          <span className="muted small">
            Opting out also reaches your devices: the next MCP &amp; skills sync removes the skill
            files it delivered there, unless you edited one by hand on the device — the hub
            won&apos;t delete your version without a forced sync.
          </span>
        </div>
      ) : null}
      {conversation.ephemeral ? (
        <Banner
          tone="accent"
          role="status"
          className="chat-banner"
          action={
            onCloseEphemeral ? (
              <Button variant="ghost" size="sm" onClick={onCloseEphemeral}>
                Close &amp; discard
              </Button>
            ) : null
          }
        >
          <strong>Temporary chat</strong> — the transcript isn&apos;t saved, searchable, or in
          Mission Control, and it&apos;s gone when closed. Only token usage counts persist, so
          quotas still apply; they carry none of the text.
        </Banner>
      ) : null}
      {conversation.archivedAt ? (
        <Banner
          tone="warn"
          role="status"
          className="chat-banner"
          action={
            onRestoreConversation ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void onRestoreConversation(conversation.id)}
              >
                Restore
              </Button>
            ) : null
          }
        >
          This conversation is archived — it keeps its messages and history, but new prompts are
          refused until it is restored.
        </Banner>
      ) : null}
      <div className="chat-header">
        <h1>{conversation.title}</h1>
        <span className="badge">{conversation.harness}</span>
        <span className="muted small">{device?.name ?? 'unknown device'}</span>
        {conversation.harness === 'opencode' ? (
          <label className="chat-model" title="Model for the next run (applies when the next prompt starts)">
            <span className="muted small">Model</span>
            <select
              aria-label="Model for this conversation"
              value={model ?? ''}
              disabled={modelBusy || running || modelsLoading}
              onChange={(event) => void handleModelChange(event.target.value)}
            >
              <option value="">
                {modelsLoading
                  ? 'Loading models…'
                  : `Device default${providers?.defaultModel ? ` (${providers.defaultModel})` : ''}`}
              </option>
              {(providers?.providers ?? []).map((provider) => (
                <optgroup key={provider.id} label={provider.name}>
                  {provider.models.map((candidate) => (
                    <option key={candidate.id} value={candidate.id}>
                      {candidate.name}
                      {modelOptionSuffix(candidate)}
                      {providers?.defaultModel === candidate.id ? ' (default)' : ''}
                    </option>
                  ))}
                </optgroup>
              ))}
              {model !== null &&
              !(providers?.providers ?? []).some((provider) =>
                provider.models.some((candidate) => candidate.id === model),
              ) ? (
                <option value={model}>{model} (no longer offered)</option>
              ) : null}
            </select>
            {(providers?.providers ?? [])
              .filter((provider) => !provider.available && provider.error)
              .map((provider) => (
                <span key={provider.id} className="muted small">
                  {provider.name}: {provider.error}
                </span>
              ))}
          </label>
        ) : null}
        <label
          className="chat-model"
          title="Project for this conversation: the project's instructions and files apply to the next run. Applies from the next run."
        >
          <span className="muted small">Project</span>
          <select
            aria-label="Project for this conversation"
            value={projectId ?? ''}
            disabled={projectBusy || running}
            onChange={(event) => void handleProjectChange(event.target.value)}
          >
            <option value="">No project</option>
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </label>
        {conversation.harness === 'opencode' &&
        (device?.kind === 'open-terminal' || device?.kind === 'local') ? (
          <label
            className="chat-model"
            title={
              device?.kind === 'local'
                ? 'Working directory on this machine for the next run (applies when the next prompt starts)'
                : 'Working directory on the device for the next run (applies when the next prompt starts)'
            }
          >
            <span className="muted small">Directory</span>
            <input
              aria-label="Working directory for this conversation"
              value={cwd}
              placeholder="Default workspace folder"
              autoComplete="off"
              spellCheck={false}
              disabled={cwdBusy || running}
              onChange={(event) => setCwd(event.target.value)}
              onBlur={() => void handleCwdCommit()}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  void handleCwdCommit()
                }
              }}
            />
            {device && !conversation.ephemeral ? (
              <button
                type="button"
                className="ghost small"
                disabled={cwdBusy || running}
                onClick={() => setFolderPickerOpen(true)}
                title="Browse folders on this device"
              >
                Browse…
              </button>
            ) : null}
          </label>
        ) : null}
        {conversation.harness === 'opencode' ? (
          <label
            className="plan-toggle"
            title="Plan mode: the agent researches and proposes a plan without editing files, running terminal commands, or using any MCP server. Applies to the next run."
          >
            <input
              type="checkbox"
              aria-label="Plan mode for this conversation"
              checked={planMode}
              disabled={planBusy || running}
              onChange={(event) => void handlePlanModeChange(event.target.checked)}
            />
            <span>Plan</span>
          </label>
        ) : null}
        {device?.kind === 'open-terminal' ? (
          <label
            className="plan-toggle"
            title={
              running && computerUse
                ? 'Computer use is on for this run. Switching it off stops desktop access immediately, including an approval card still waiting; switching it back on applies to the next run.'
                : 'Computer use: let the agent look at this device\'s desktop, and ask you before its first click, key press, typing or scrolling in each run. Watch live in the Desktop pane.'
            }
          >
            <input
              type="checkbox"
              aria-label="Computer use for this conversation"
              checked={computerUse}
              disabled={computerUseBusy || (running && !computerUse)}
              onChange={(event) => void handleComputerUseChange(event.target.checked)}
            />
            <span>Computer use</span>
          </label>
        ) : null}
        {device?.kind === 'open-terminal' && computerUse && onOpenDesktop ? (
          <button
            type="button"
            className="ghost"
            onClick={onOpenDesktop}
            title="Open the Desktop pane to watch the agent operate GUI apps"
          >
            View Desktop
          </button>
        ) : null}
        {device?.kind === 'open-terminal' ? (
          <button
            type="button"
            className="ghost"
            aria-pressed={filesOpen}
            onClick={() => setFilesOpen((value) => !value)}
            title="Browse the workspace files for this conversation"
          >
            Files
          </button>
        ) : null}
        {device && (device.kind === 'open-terminal' || device.kind === 'local') ? (
          <button
            type="button"
            className="ghost"
            aria-pressed={gitOpen}
            onClick={() => setGitOpen((value) => !value)}
            title="Inspect working git diff, commit changes, or open a pull request"
          >
            Diff / PR
          </button>
        ) : null}
        {!conversation.ephemeral && visibleMcps.length + deletedMcps.length > 0 ? (
          <button
            type="button"
            className="ghost"
            aria-pressed={mcpPickerOpen}
            disabled={running || mcpBusy}
            onClick={() => setMcpPickerOpen((v) => !v)}
            title="Choose which org-approved MCP servers are active for this conversation (opt-in)"
          >
            MCPs ({planMode ? 'off in plan mode' : `${(enabledMcps ?? []).length}/${mcpCountable.length}`})
          </button>
        ) : null}
        {orgSkillItems.length > 0 && skillSettings ? (
          <button
            type="button"
            className="ghost"
            aria-pressed={skillsPickerOpen}
            disabled={running || skillsBusy}
            onClick={() => setSkillsPickerOpen((v) => !v)}
            title="View or opt out of org skills & plugin prompt rules for your chats"
          >
            Org skills (
            {skillSettings.enabled
              ? `${orgSkillItems.filter((s) => !skillSettings.disabledSlugs.includes(s.slug)).length}/${orgSkillItems.length}`
              : 'off'}
            )
          </button>
        ) : null}
        <button
          type="button"
          className="ghost"
          aria-pressed={artifactsOpen}
          onClick={() => setArtifactsOpen((value) => !value)}
          title="Preview artifacts (HTML, Markdown, SVG, code) from this conversation"
        >
          Artifacts{artifacts.length > 0 ? ` (${artifacts.length})` : ''}
        </button>
        {!conversation.ephemeral ? (
          <a
            className="button ghost"
            href={conversationExportUrl(conversation.id)}
            download
            title="Download this conversation as a Markdown (.md) file"
          >
            Export (.md)
          </a>
        ) : null}
        <span className="spacer" />
        <span className="chat-status">
          <span className={`dot ${running ? 'online' : 'unknown'}`} />
          <span className="muted small">{running ? 'running' : 'idle'}</span>
        </span>
      </div>

      {conversation.harness === 'opencode' ? (
        <div className="context-bar">
          <span
            className="context-meter"
            title="Every run starts a fresh agent session and the hub doesn't replay this conversation into it, so this is the size of a run, not how full the conversation is. Unknown means the agent didn't report it — the hub never estimates from text length."
          >
            {meter.percent !== null ? (
              <span className="context-track" aria-hidden="true">
                <span
                  className="context-fill"
                  style={{ width: `${Math.min(100, Math.max(0, meter.percent))}%` }}
                />
              </span>
            ) : null}
            <span>{meter.text}</span>
          </span>
          {compacting ? (
            <span className="context-compacting" role="status">
              Compacting this run's context…
            </span>
          ) : null}
          <button
            type="button"
            className="ghost small"
            onClick={() => setInspectorOpen(true)}
          >
            Inspect context
          </button>
          {chosenModel ? (
            <span className="muted small">
              {modelFactsLine(chosenModel) ||
                "The server didn't report facts for this model"}
            </span>
          ) : null}
        </div>
      ) : null}
      <Dialog
        open={Boolean(pendingSwitch)}
        onOpenChange={(open) => {
          if (!open) setPendingSwitch(null)
        }}
        title="Runs like the last one may not fit"
        ariaLabel="That model may be too small for runs like the last one"
        size="sm"
        footer={
          pendingSwitch ? (
            <>
              <Button variant="ghost" onClick={() => setPendingSwitch(null)}>
                Keep current model
              </Button>
              <Button
                variant="primary"
                onClick={() => {
                  const next = pendingSwitch.next
                  setPendingSwitch(null)
                  void applyModelChange(next)
                }}
              >
                Switch anyway
              </Button>
            </>
          ) : null
        }
      >
        <p className="small chat-dialog-copy">{pendingSwitch?.warning.message}</p>
      </Dialog>
      <div
        className="chat-main"
        style={{ '--chat-side-width': `${sidePane.width}px` } as CSSProperties}
      >
      <div className="chat-scroll">
        {messages.map((message, messageIndex) => {
          const isHidden = (message as ChatMessage & { hiddenFromContext?: boolean }).hiddenFromContext === true
          const canBranch =
            !running &&
            !message.rewound &&
            !conversation.ephemeral &&
            !message.id.startsWith('local-') &&
            Boolean(branchTargetDeviceId)
          const canToggleHidden =
            !running &&
            !message.rewound &&
            !conversation.ephemeral &&
            !conversation.sharedWithMe &&
            !conversation.archivedAt &&
            !message.id.startsWith('local-')
          const canEditOrRegenerate =
            !running &&
            !message.rewound &&
            !conversation.ephemeral &&
            !conversation.sharedWithMe &&
            !conversation.archivedAt &&
            !message.id.startsWith('local-') &&
            (message.role === 'user' || message.role === 'assistant')
          const roleClass =
            message.role === 'user'
              ? 'user'
              : message.role === 'assistant'
                ? 'assistant'
                : message.role === 'system'
                  ? 'system'
                  : ''
          const articleClass = [
            'message',
            roleClass,
            message.id === highlightedId ? 'highlighted' : '',
            message.rewound ? 'rewound' : '',
            isHidden ? 'hidden-msg' : '',
          ]
            .filter(Boolean)
            .join(' ')
          return (
          <Fragment key={message.id}>
            <article id={`message-${message.id}`} className={articleClass}>
              {message.role !== 'system' ? <MessageAvatar role={message.role} /> : null}
              <div className="msg-body">
                <div className="msg-head">
                  <span className="msg-role">{message.role}</span>
                  {message.toolName ? <Tag tone="neutral">{message.toolName}</Tag> : null}
                  {message.rewound ? (
                    <Tag
                      tone="neutral"
                      title="This message belongs to a run undone by a checkpoint rewind"
                    >
                      rewound
                    </Tag>
                  ) : null}
                  {!conversation.sharedWithMe && isHidden ? (
                    <Tag
                      tone="neutral"
                      title="Excluded from exports, search, forks, and shared views"
                    >
                      Hidden from export/search/sharees
                    </Tag>
                  ) : null}
                  {canEditOrRegenerate || canToggleHidden || canBranch ? (
                    <div className="chat-msg-actions">
                      {canToggleHidden ? (
                        <button
                          type="button"
                          className="ghost small"
                          disabled={hiddenBusyId === message.id}
                          title={
                            isHidden
                              ? 'Include this message in model context again'
                              : 'Hide this message from model context on future turns'
                          }
                          onClick={() => void handleToggleMessageHidden(message.id, isHidden)}
                        >
                          {hiddenBusyId === message.id ? '…' : isHidden ? 'Unhide' : 'Hide'}
                        </button>
                      ) : null}
                      {canBranch ? (
                        <button
                          type="button"
                          className="ghost small"
                          disabled={forkBusy}
                          title="Fork the full conversation to continue separately"
                          onClick={() => void handleBranchFromMessage()}
                        >
                          {forkBusy ? 'Forking…' : 'Fork chat'}
                        </button>
                      ) : null}
                      {canEditOrRegenerate ? (
                        message.role === 'user' ? (
                          <button
                            type="button"
                            className="ghost small"
                            title="Edit this prompt and resend from here"
                            onClick={() => void handleEditUserMessage(message.id)}
                          >
                            Edit
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="ghost small"
                            title="Regenerate this response"
                            onClick={() => void handleRegenerateAssistantMessage(messageIndex)}
                          >
                            Regenerate
                          </button>
                        )
                      ) : null}
                    </div>
                  ) : null}
                </div>
                <div className="msg-content">
                  {message.content}
                  {message.attachments && message.attachments.length > 0 ? (
                    <MessageAttachments
                      attachments={message.attachments}
                      conversationId={conversation.id}
                    />
                  ) : null}
                </div>
              </div>
            </article>
            {(checkpointsAfter.get(message.id) ?? []).map(renderCheckpoint)}
          </Fragment>
          )
        })}

        {trailingCheckpoints.map(renderCheckpoint)}

        {queuedPrompts.map((item) => (
          <article key={item.id} className="message user queued">
            <MessageAvatar role="user" />
            <div className="msg-body">
              <div className="msg-head">
                <span className="msg-role">user</span>
            {item.status === 'queued' ? (
              <span className="badge" title={`Queued at ${new Date(item.createdAt).toLocaleString()}; expires ${new Date(item.expiresAt).toLocaleString()}`}>
                Queued — will send when {device?.name ?? 'the device'} is back
              </span>
            ) : item.status === 'expired' ? (
              <span className="badge" title="The device did not come back within 24 hours">
                Expired — not sent
              </span>
            ) : (
              <span className="badge" title={item.error ?? undefined}>
                Could not send{item.error ? ` — ${item.error}` : ''}
              </span>
            )}
              </div>
              <div className="msg-content">
            {item.text}
            {item.status === 'queued' ? (
              <button
                type="button"
                className="ghost small"
                disabled={queueBusyId === item.id}
                onClick={() => void handleCancelQueued(item)}
              >
                {queueBusyId === item.id ? 'Cancelling…' : 'Cancel'}
              </button>
            ) : null}
              </div>
            </div>
          </article>
        ))}

        {lastRewind ? (
          <div className="rewind-result" role="status">
            <strong>Rewind complete.</strong> Restored {lastRewind.restored.length} file(s),
            removed {lastRewind.deleted.length} created file(s), flagged{' '}
            {lastRewind.messagesRewound} message(s) as rewound.
            {lastRewind.notRestored.length > 0 ? (
              <>
                {' '}
                Could not restore:
                <ul>
                  {lastRewind.notRestored.map((miss) => (
                    <li key={miss.path}>
                      {miss.path} — {miss.reason}
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </div>
        ) : null}

        {thinking.length > 0 ? (
          <details className="thinking">
            <summary>Thinking</summary>
            <pre>{thinking}</pre>
          </details>
        ) : null}

        {tools.map((tool) => (
          <details key={tool.id} className="tool">
            <summary>
              {tool.name}
              {tool.ok === true ? <span className="tool-status ok">ok</span> : null}
              {tool.ok === false ? <span className="tool-status fail">failed</span> : null}
            </summary>
            {isDiffTool(tool.name) ? (
              <DiffPreview
                toolName={tool.name}
                args={tool.args}
                device={device}
                cwd={conversation.cwd}
              />
            ) : (
              <pre>{pretty(tool.args)}</pre>
            )}
            {tool.result !== undefined ? <pre>{pretty(tool.result)}</pre> : null}
          </details>
        ))}

        {permission ? (
          <div className="permission">
            <h3>Permission requested: {permission.tool}</h3>
            {conversation.sharedWithMe ? (
              <p className="muted small">
                This conversation is shared with you read-only, so only its owner can answer.
              </p>
            ) : null}
            {isDiffTool(permission.tool) ? (
              <>
                <DiffPreview
                  toolName={permission.tool}
                  args={permission.args}
                  device={device}
                  cwd={conversation.cwd}
                />
                <p className="muted small">
                  Accept applies this edit (the agent executes it after you allow it); Reject
                  leaves the file unchanged.
                </p>
                {conversation.sharedWithMe ? null : (
                <div className="options">
                  <button
                    type="button"
                    className="primary"
                    onClick={() => void handleDiffDecision('accept')}
                  >
                    Accept
                  </button>
                  <button
                    type="button"
                    className="danger"
                    onClick={() => void handleDiffDecision('reject')}
                  >
                    Reject
                  </button>
                  {pickAlwaysOption(permission.options) ? (
                    <button
                      type="button"
                      className="ghost"
                      onClick={() => void handleDiffDecision('always')}
                    >
                      Always allow
                    </button>
                  ) : null}
                </div>
                )}
              </>
            ) : conversation.sharedWithMe ? null : (
              <div className="options">
                {permission.options.map((option, idx) => {
                  const lower = `${option.id} ${option.label}`.toLowerCase()
                  const isDeny = lower.includes('deny') || lower.includes('reject') || lower.includes('cancel')
                  const cls = isDeny ? 'ghost' : idx === 0 ? 'primary' : 'secondary'
                  return (
                    <button
                      key={option.id}
                      type="button"
                      className={cls}
                      onClick={() => void handlePermission(option.id)}
                    >
                      {option.label}
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        ) : null}

        {computerApproval ? (
          <div className="permission computer-approval">
            <h3>Let the agent use the desktop on {computerApproval.deviceName}?</h3>
            {computerApproval.firstAction ? (
              <ComputerFirstAction action={computerApproval.firstAction} />
            ) : (
              <p>
                The run is waiting for its owner to allow desktop actions, starting with{' '}
                {computerToolKind(computerApproval.tool)}. What the agent would do on their
                screen isn't part of a shared conversation.
              </p>
            )}
            <p className="muted small">
              Allowing covers clicking, typing, key presses and scrolling for the rest of this
              run, without asking again. It doesn't carry to the next run, and switching
              Computer use off above stops it immediately. Denying means no desktop actions for
              the rest of this run, while looking at the screen keeps working. If nobody answers
              by {new Date(computerApproval.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })},
              the hub treats the silence as no.
            </p>
            {conversation.sharedWithMe ? (
              <p className="muted small">Only the device's owner can answer this.</p>
            ) : (
              <div className="options">
                {computerApproval.options.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    className={option.id === 'deny' ? 'danger' : 'primary'}
                    onClick={() => void handleComputerApproval(option.id)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : null}
        {!computerApproval && computerApprovalNotice ? (
          <p className="muted small computer-approval-notice">{computerApprovalNotice}</p>
        ) : null}

        {streamText.length > 0 ? (
          <article className="message assistant streaming">
            <MessageAvatar role="assistant" />
            <div className="msg-body">
              <div className="msg-head">
                <span className="msg-role">assistant</span>
              </div>
              <div className="msg-content">{streamText}</div>
            </div>
          </article>
        ) : null}

        {usage ? <div className="usage-inline">{usageLine(usage)}</div> : null}

        {error ? <div className="error">{error}</div> : null}

        <div ref={bottomRef} />
      </div>
        {(filesOpen && device) || (gitOpen && device) || artifactsOpen ? (
          <ResizeHandle
            label="Resize chat side pane"
            handleProps={sidePane.handleProps}
          />
        ) : null}
        {filesOpen && device ? (
          <ConversationFiles
            device={device}
            rootPath={conversation.cwd}
            refreshKey={filesRefreshKey}
            onClose={() => setFilesOpen(false)}
          />
        ) : null}
        {gitOpen && device ? (
          <GitDiffPane
            device={device}
            rootPath={conversation.cwd}
            refreshKey={filesRefreshKey}
            onClose={() => setGitOpen(false)}
          />
        ) : null}
        {artifactsOpen ? (
          <ArtifactsPanel
            artifacts={artifacts}
            device={device}
            rootPath={conversation.cwd}
            refreshKey={filesRefreshKey}
            onClose={() => setArtifactsOpen(false)}
          />
        ) : null}
      </div>

      {conversation.sharedWithMe ? (
        <div className="composer fork-bar">
          <p className="small chat-dialog-copy">
            Shared with you — read-only. Fork it onto your own device to continue it; the
            original stays with its owner.
          </p>
          <div className="composer-actions">
            <label className="small">
              Your device{' '}
              <select
                value={forkDeviceId}
                onChange={(event) => setForkDeviceId(event.target.value)}
                disabled={forkBusy || runnableForkDevices.length === 0}
              >
                {runnableForkDevices.length === 0 ? (
                  <option value="">No runnable device</option>
                ) : null}
                {runnableForkDevices.map((device) => (
                  <option key={device.id} value={device.id}>
                    {device.name}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="primary"
              disabled={!forkDeviceId || forkBusy}
              onClick={() => void handleFork()}
            >
              {forkBusy ? 'Forking…' : 'Fork to continue'}
            </button>
          </div>
          {forkError ? <div className="error">{forkError}</div> : null}
        </div>
      ) : (
      <form
        className={dragOver ? 'composer drag-over' : 'composer'}
        onSubmit={handleSend}
        onDragOver={handleComposerDragOver}
        onDragLeave={handleComposerDragLeave}
        onDrop={handleComposerDrop}
      >
        {pendingAttachments.length > 0 ? (
          <div className="pending-attachments" aria-label="Attachments for the next message">
            {pendingAttachments.map((attachment) => (
              <span key={attachment.id} className="pending-attachment">
                {attachment.filename} · {formatAttachmentSize(attachment.sizeBytes)}
                <button
                  type="button"
                  className="ghost small"
                  aria-label={`Remove ${attachment.filename}`}
                  onClick={() => void handleRemovePendingAttachment(attachment)}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        ) : null}

        {attachError ? <div className="error">{attachError}</div> : null}

        <input
          ref={fileInputRef}
          type="file"
          className="attach-input"
          accept={ATTACHMENT_ACCEPT}
          multiple
          aria-label="Attach a file"
          onChange={(event) => {
            void handleAttachFiles(event.target.files)
            event.target.value = ''
          }}
        />

        {slashOpen ? (
          <ul className="slash-menu" role="listbox" aria-label="Saved prompts">
            {slashMatches.map((prompt, index) => (
              <li key={prompt.id}>
                <button
                  type="button"
                  role="option"
                  aria-selected={index === Math.min(slashIndex, slashMatches.length - 1)}
                  className={index === Math.min(slashIndex, slashMatches.length - 1) ? 'slash-item active' : 'slash-item'}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => selectSavedPrompt(prompt)}
                >
                  <span className="slash-name">/{prompt.name}</span>
                  {prompt.description ? <span className="muted small">{prompt.description}</span> : null}
                  <span className="slash-scope">{prompt.scope === 'project' ? 'Project' : 'Mine'}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : atOpen ? (
          <ul className="slash-menu" role="listbox" aria-label="Skills">
            {atMatches.map((skill, index) => (
              <li key={skill.slug}>
                <button
                  type="button"
                  role="option"
                  aria-selected={index === Math.min(atIndex, atMatches.length - 1)}
                  className={index === Math.min(atIndex, atMatches.length - 1) ? 'slash-item active' : 'slash-item'}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => selectAtSkill(skill)}
                >
                  <span className="slash-name">@{skill.slug}</span>
                  <span className="muted small">{skill.name}</span>
                  <span className="slash-scope">Skill</span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}

        <textarea
          ref={composerRef}
          aria-label="Message"
          placeholder={
            conversation.archivedAt
              ? 'Restore this conversation to send new messages'
              : planMode
                ? 'Plan with the agent… (plan mode: no file edits or terminal commands)'
                : `Message the ${conversation.harness} harness… (Enter sends, Shift+Enter adds a line)`
          }
          disabled={Boolean(conversation.archivedAt)}
          value={input}
          rows={2}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={handleKeyDown}
          onPaste={handleComposerPaste}
        />
        <div className="composer-actions">
          {!conversation.ephemeral ? (
            <Popover
              open={assistantPickerOpen}
              onOpenChange={(next) => void handleAssistantPickerOpenChange(next)}
              side="top"
              align="start"
              ariaLabel="Use saved assistant"
              className="assistant-popover"
              trigger={
                <button
                  type="button"
                  className="ghost"
                  disabled={running || Boolean(conversation.archivedAt)}
                  title="Insert a saved assistant's instructions or starter prompt"
                >
                  Use assistant
                </button>
              }
            >
              <div className="assistant-popover-body">
                <div className="assistant-popover-head">
                  <strong className="small">Saved assistants</strong>
                  <span className="spacer" />
                  <button
                    type="button"
                    className="ghost small"
                    disabled={creatingAssistant}
                    onClick={() => {
                      setAssistantCreateOpen((open) => !open)
                      setCreateAssistantError('')
                    }}
                  >
                    {assistantCreateOpen ? 'Cancel' : '+ New'}
                  </button>
                </div>
                <div className="muted small assistant-popover-desc">
                  Picking an assistant inserts its instructions into the draft composer.
                </div>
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
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          event.stopPropagation()
                        }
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
                      <button
                        type="button"
                        className="ghost small"
                        disabled={creatingAssistant}
                        onClick={() => void handleCreateAssistant(false)}
                      >
                        {creatingAssistant ? 'Saving…' : 'Save'}
                      </button>
                      <button
                        type="button"
                        className="primary small"
                        disabled={creatingAssistant}
                        onClick={() => void handleCreateAssistant(true)}
                      >
                        {creatingAssistant ? 'Saving…' : 'Save & use'}
                      </button>
                    </div>
                  </div>
                ) : null}
                {assistantsLoading ? (
                  <div className="muted small assistant-popover-status">
                    Loading assistants…
                  </div>
                ) : assistantsError ? (
                  <div className="error small assistant-popover-status">
                    {assistantsError}
                  </div>
                ) : assistants.length === 0 ? (
                  <div className="muted small assistant-popover-status">
                    No saved assistants yet. Click + New to create one.
                  </div>
                ) : (
                  assistants.map((assistant) => {
                    const instructionPreview = assistant.instructions.trim()
                    return (
                      <button
                        key={assistant.id}
                        type="button"
                        className="slash-item assistant-item"
                        onClick={() => handleApplyAssistant(assistant)}
                      >
                        <span className="slash-name assistant-item-name">
                          <span>{assistant.name}</span>
                          {assistant.isOrgShared ? (
                            <Tag
                              tone="accent"
                              title="Shared with everyone in this workspace"
                            >
                              Org
                            </Tag>
                          ) : null}
                        </span>
                        {assistant.description ? (
                          <span className="muted small">{assistant.description}</span>
                        ) : null}
                        {instructionPreview && (assistant.isOrgShared || !assistant.description) ? (
                          <span className="muted small assistant-item-preview">
                            {instructionPreview.length > 160
                              ? `${instructionPreview.slice(0, 157)}…`
                              : instructionPreview}
                          </span>
                        ) : !assistant.description && assistant.starterPrompts[0] ? (
                          <span className="muted small">{assistant.starterPrompts[0]}</span>
                        ) : null}
                      </button>
                    )
                  })
                )}
              </div>
            </Popover>
          ) : null}
          <button
            type="button"
            className="ghost"
            disabled={running || attaching || Boolean(conversation.ephemeral)}
            title="Attach an image or file (png, jpeg, gif, webp, txt, md, csv, pdf; up to 5 MB each)"
            onClick={() => fileInputRef.current?.click()}
          >
            {attaching ? 'Attaching…' : 'Attach'}
          </button>
          {!conversation.ephemeral ? (
            <button
              type="button"
              className="ghost"
              disabled={running || attaching || Boolean(conversation.archivedAt)}
              title="Capture a window or screen region straight into this prompt (desktop app: Cmd/Ctrl+Shift+S)"
              onClick={() => void handleCaptureScreen()}
            >
              Screenshot
            </button>
          ) : null}
          <DictationButton
            disabled={Boolean(conversation.archivedAt) || running}
            onTranscript={(spoken) =>
              setInput((prev) => (prev.trim() ? `${prev.replace(/\s+$/, '')} ${spoken}` : spoken))
            }
            onError={(msg) => setAttachError(msg)}
          />
          {running ? (
            <button type="button" className="danger" onClick={() => void handleStop()}>
              Stop
            </button>
          ) : null}
          <button
            type="submit"
            className="primary"
            disabled={
              Boolean(conversation.archivedAt) ||
              running ||
              (!input.trim() && pendingAttachments.length === 0)
            }
          >
            {running ? 'Running…' : 'Send'}
          </button>
        </div>
      </form>
      )}
      {folderPickerOpen && device ? (
        <FolderPickerModal
          deviceId={device.id}
          initialPath={cwd || conversation.cwd}
          onSelect={(picked) => void handleCwdPick(picked)}
          onClose={() => setFolderPickerOpen(false)}
        />
      ) : null}
      {inspectorOpen ? (
        <ContextInspector
          conversationId={conversation.id}
          draftText={input}
          canEdit={!conversation.sharedWithMe && !conversation.archivedAt}
          onClose={() => setInspectorOpen(false)}
        />
      ) : null}
    </div>
  )
}

type PermissionOption = { id: string; label: string }

/** Plain words for a canonical desktop tool. */
function computerToolKind(tool: string): string {
  switch (tool) {
    case 'desktop_type':
      return 'typing'
    case 'desktop_key':
      return 'a key press'
    case 'desktop_scroll':
      return 'scrolling'
    default:
      return 'a click'
  }
}

/**
 * The first action, exactly as the hub validated it. Typed text gets its
 * own block rather than a quoted fragment, because that's the part a
 * person actually needs to read before they say yes.
 */
function ComputerFirstAction({ action }: { action: ComputerUseFirstAction }) {
  if (action.tool === 'desktop_type') {
    return (
      <>
        <p>First, it would type this into whatever control has focus:</p>
        <pre className="computer-approval-text">{action.text}</pre>
      </>
    )
  }
  if (action.tool === 'desktop_key') {
    return (
      <p>
        First, it would send the key press <code>{action.key}</code>.
      </p>
    )
  }
  if (action.tool === 'desktop_scroll') {
    return (
      <p>
        First, it would scroll {action.direction} {action.amount ?? 3} notches at ({action.x},{' '}
        {action.y}).
      </p>
    )
  }
  const button = action.button && action.button !== 'left' ? `${action.button}-` : ''
  return (
    <p>
      First, it would {action.double ? 'double-' : button}click at ({action.x}, {action.y}).
    </p>
  )
}

/** A short line for endings the transcript wouldn't otherwise explain. */
function computerApprovalResolvedText(
  event: Extract<StreamEvent, { type: 'computer_use.approval_resolved' }>,
): string {
  switch (event.reason) {
    case 'approved':
      return 'Desktop actions allowed for the rest of this run.'
    case 'denied':
      return 'Desktop actions denied for this run. Looking still works.'
    case 'timeout':
      return 'Nobody answered the desktop approval in time, so the hub treated it as no. Looking still works.'
    case 'toggle_off':
      return 'Computer use went off, so the waiting desktop action didn\'t happen.'
    case 'plan_mode':
      return 'Plan mode went on, so the waiting desktop action didn\'t happen.'
    case 'transport_disconnect':
      return 'The connection carrying the desktop call went away before anyone answered, so the card came down. The agent can ask again.'
    case 'device_disconnected':
    case 'device_deleted':
      return 'The device went away while a desktop action was waiting, so it didn\'t happen.'
    case 'governance_off':
      return 'Workspace policy switched computer use off, so the waiting desktop action didn\'t happen.'
    case 'cancelled':
    case 'run_finished':
      return ''
    default:
      return 'Desktop access was revoked, so the waiting action didn\'t happen.'
  }
}

/**
 * Pick the allow-once option out of an agent's permission options
 * (OpenCode sends `once` / `always` / `reject`). Falls back to any
 * non-always allow, then to the first option.
 */
function pickAllowOnceOption(options: PermissionOption[]): PermissionOption | undefined {
  return (
    options.find((option) => option.id === 'once' || option.label.toLowerCase() === 'allow once') ??
    options.find(
      (option) =>
        /allow/.test(option.id.toLowerCase()) &&
        !/always/.test(option.id.toLowerCase()) &&
        !/always/.test(option.label.toLowerCase()),
    ) ??
    options[0]
  )
}

/** Pick the reject/deny option out of an agent's permission options. */
function pickRejectOption(options: PermissionOption[]): PermissionOption | undefined {
  return (
    options.find(
      (option) =>
        option.id === 'reject' ||
        option.id === 'deny' ||
        /reject|deny/.test(option.label.toLowerCase()),
    ) ?? options[options.length - 1]
  )
}

/** Pick the always-allow option, when the agent offered one. */
function pickAlwaysOption(options: PermissionOption[]): PermissionOption | null {
  return (
    options.find((option) => option.id === 'always' || /always/.test(option.label.toLowerCase())) ??
    null
  )
}

function pretty(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}

/* ------------------------------------------------------------------------- */
/* Checkpoint timeline entries                                               */
/* ------------------------------------------------------------------------- */

interface CheckpointEntryProps {
  checkpoint: ConversationCheckpoint
  /** A run is live: rewinding is refused server-side, so don't offer it. */
  running: boolean
  /** This entry is in its two-step confirm state. */
  confirming: boolean
  /** A rewind request is in flight. */
  busy: boolean
  onAsk: () => void
  onCancel: () => void
  onConfirm: () => void
}

/**
 * One run's checkpoint on the conversation timeline (see
 * docs/checkpoints.md): when the checkpoint was taken, how many files
 * the run modified / created / deleted, which files could not be
 * checkpointed (and why), and a Rewind action behind a two-step confirm
 * — rewinding undoes this run and every later one, so the first click
 * only arms the button. An unfinished checkpoint (no finishedAt yet)
 * is labelled incomplete with Rewind disabled; the server refuses
 * rewinding one too.
 */
function CheckpointEntry({
  checkpoint,
  running,
  confirming,
  busy,
  onAsk,
  onCancel,
  onConfirm,
}: CheckpointEntryProps) {
  const { summary } = checkpoint
  const total = summary.modified + summary.created + summary.deleted + summary.uncheckpointed
  // Entries are persisted only when the run finishes; without a
  // finishedAt the checkpoint has nothing captured yet (its run is
  // still going, or the hub stopped mid-run), so say so instead of
  // presenting it as an empty-but-rewindable checkpoint.
  const unfinished = !checkpoint.finishedAt
  return (
    <div className="checkpoint-entry">
      <div className="checkpoint-head">
        <span className="checkpoint-title">Checkpoint</span>
        <span className="muted small">{new Date(checkpoint.createdAt).toLocaleString()}</span>
        {unfinished ? (
          <span
            className="badge"
            title="This checkpoint's run has not finished, so no file changes have been captured for it yet"
          >
            incomplete
          </span>
        ) : null}
        {checkpoint.rewoundAt ? (
          <span className="badge" title="The conversation was rewound to this checkpoint">
            rewound to here
          </span>
        ) : null}
        <span className="spacer" />
        {confirming ? (
          <>
            <span className="muted small">
              Undo this run and every later run's file changes?
            </span>
            <button type="button" className="danger" disabled={busy} onClick={onConfirm}>
              {busy ? 'Rewinding…' : 'Confirm rewind'}
            </button>
            <button type="button" className="ghost" disabled={busy} onClick={onCancel}>
              Cancel
            </button>
          </>
        ) : (
          <button
            type="button"
            className="ghost"
            disabled={running || busy || unfinished}
            title={
              running
                ? 'Stop the current run before rewinding'
                : unfinished
                  ? 'This checkpoint is not finished yet'
                  : 'Restore the working directory to this checkpoint, undoing this run and every later run'
            }
            onClick={onAsk}
          >
            Rewind
          </button>
        )}
      </div>
      <div className="muted small">
        {unfinished
          ? 'Checkpoint incomplete — this run has not finished, so no file changes have been captured yet.'
          : total === 0
            ? 'No file changes were captured for this run.'
            : `${summary.modified} modified · ${summary.created} created · ${summary.deleted} deleted` +
              (summary.uncheckpointed > 0
                ? ` · ${summary.uncheckpointed} not checkpointed (cannot be restored)`
                : '')}
      </div>
      {checkpoint.files.length > 0 ? (
        <details className="checkpoint-files">
          <summary>Files</summary>
          <ul>
            {checkpoint.files.map((file) => (
              <li key={file.path}>
                <span className="badge">{file.kind}</span> {file.path}
                {file.captured ? null : (
                  <span className="muted small"> — not checkpointed: {file.reason ?? 'no pre-image was captured'}</span>
                )}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  )
}

/* ------------------------------------------------------------------------- */
/* Message attachments                                                       */
/* ------------------------------------------------------------------------- */

/** Attachments rendered under a chat message (images as thumbnails). */
function MessageAttachments({
  attachments,
  conversationId,
}: {
  attachments: ChatAttachment[]
  conversationId: string
}) {
  return (
    <span className="message-attachments">
      {attachments.map((attachment) =>
        attachment.mimeType.startsWith('image/') ? (
          <AttachmentImage
            key={attachment.id}
            attachment={attachment}
            conversationId={conversationId}
          />
        ) : (
          <span
            key={attachment.id}
            className="attachment-file"
            title={`${attachment.filename} · ${formatAttachmentSize(attachment.sizeBytes)}`}
          >
            {attachment.filename} · {formatAttachmentSize(attachment.sizeBytes)}
          </span>
        ),
      )}
    </span>
  )
}

/** An image attachment, loaded lazily from the download endpoint. */
function AttachmentImage({
  attachment,
  conversationId,
}: {
  attachment: ChatAttachment
  conversationId: string
}) {
  const [dataUrl, setDataUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let cancelled = false
    getAttachment(conversationId, attachment.id)
      .then((download) => {
        if (!cancelled) setDataUrl(`data:${download.mimeType};base64,${download.dataBase64}`)
      })
      .catch(() => {
        if (!cancelled) setFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [conversationId, attachment.id])
  if (failed || !dataUrl) {
    return (
      <span
        className="attachment-file"
        title={`${attachment.filename} · ${formatAttachmentSize(attachment.sizeBytes)}`}
      >
        {attachment.filename} · {formatAttachmentSize(attachment.sizeBytes)}
      </span>
    )
  }
  return (
    <img
      className="attachment-thumb"
      src={dataUrl}
      alt={attachment.filename}
      title={`${attachment.filename} · ${formatAttachmentSize(attachment.sizeBytes)}`}
    />
  )
}

/** Human size for an attachment chip (`123 KB`, `1.2 MB`). */
function formatAttachmentSize(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} B`
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`
}

function usageLine(usage: Usage): string {
  const parts = [
    `in ${usage.inputTokens}`,
    `out ${usage.outputTokens}`,
    `cache r/w ${usage.cacheReadTokens}/${usage.cacheWriteTokens}`,
    `ttft ${usage.ttftMs}ms`,
    `${usage.durationMs}ms`,
  ]
  return parts.join(' · ')
}
