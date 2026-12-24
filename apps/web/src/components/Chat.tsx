import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ClipboardEvent, DragEvent, FormEvent, KeyboardEvent } from 'react'
import type {
  Artifact,
  AtMentionItem,
  BrowserBridgeStatus,
  ChatAttachment,
  ChatMessage,
  Conversation,
  ConversationApprovalMode,
  ConversationContext,
  ModelSwitchWarning,
  ComputerUseFirstAction,
  ConversationCheckpoint,
  Device,
  DeviceProviders,
  DeviceSandboxMode,
  DeviceSandboxNetwork,
  McpServer,
  MemoryCategory,
  OrgGovernancePolicy,
  OrgPlugin,
  OrgSkill,
  Project,
  QueuedPrompt,
  RewindResult,
  RichArtifact,
  RichArtifactSummary,
  SavedPrompt,
  SlashCompletionItem,
  StreamEvent,
  Usage,
  UserMemory,
  UserOrgSkillSettings,
  VoiceCapabilities,
  WebSearchSettingsView,
} from '@overseeker/shared'
import { ALLOW_FOR_CHAT_OPTION_ID, MAX_MEMORY_CONTENT_LENGTH, MEMORY_CATEGORIES, contextMeterReading, filterAtMentions, filterSlashCompletions, findOAuthConnectorPreset, firstPromptPlaceholder, isNativeOAuthConnectorProvider, modelFactsLine, modelOptionSuffix, modelSwitchWarning, slashCommandQuery } from '@overseeker/shared'
import {
  ATTACHMENT_ACCEPT,
  ApiError,
  branchConversationMessage,
  cancelEphemeralRun,
  cancelQueuedPrompt,
  cancelRun,
  consumePendingScreenshot,
  conversationExportUrl,
  createAssistant,
  createMemory,
  deleteAttachment,
  deleteMemory,
  errorMessage,
  forkConversation,
  getActivepiecesStatus,
  getAttachment,
  getBrowserBridgeStatus,
  getConversationContext,
  getDeviceProviders,
  getMemories,
  getUserOrgSkillSettings,
  getVoiceCapabilities,
  getWebSearchSettings,
  isOwnedDevice,
  isRunnableDevice,
  listAssistants,
  listAvailablePrompts,
  listCheckpoints,
  listEphemeralMessages,
  listMcpServers,
  listMessages,
  listOAuthConnectors,
  listOrgPlugins,
  listOrgSkills,
  listQueuedPrompts,
  listRichArtifacts,
  respondEphemeralPermission,
  respondPermission,
  rewindCheckpoint,
  sendEphemeralPrompt,
  sendPrompt,
  setMessageHidden,
  subscribeEphemeralEvents,
  subscribeEvents,
  synthesizeSpeech,
  regenerateConversationMessage,
  selectConversationBranch,
  updateConversation,
  updateDevice,
  updateMemory,
  updateUserOrgSkillSettings,
  uploadAttachment,
} from '../api.js'
import type { SavedAssistant } from '../api.js'
import { composerSubmitAction, isNearBottom } from '../chat-behavior.js'
import { DiffPreview, isDiffTool } from './DiffView.js'
import { ConversationFiles } from './ConversationFiles.js'
import { ArtifactsPanel } from './Artifacts.js'
import { BrowserPanel } from './Browser.js'
import {
  ComposerControls,
  type ComposerConnectorItem,
  type ComposerEffort,
  type ComposerResponseStyle,
} from './ComposerControls.js'
import { DesktopPanel } from './Desktop.js'
import { DictationButton } from './DictationButton.js'
import { FilesPanel } from './Files.js'
import { FolderPickerModal } from './FolderPickerModal.js'
import { GitDiffPane } from './GitDiffPane.js'
import { ContextInspector } from './ContextInspector.js'
import { downloadArtifactFile } from './InlineArtifactCard.js'
import { MarkdownView } from './MarkdownView.js'
import { TerminalPanel } from './Terminal.js'
import { VoiceModeControls, VoiceModeToggleButton } from './VoiceModeControls.js'
import { extractArtifactsFromMessages } from '@overseeker/shared'
import {
  Banner,
  Button,
  ButtonGroup,
  Dialog,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuSeparator,
  Popover,
  ResizeHandle,
  Select,
  Tag,
  Textarea,
  Tooltip,
  useResizablePane,
} from '../ui/index.js'

export type WorkspaceRightTab =
  | 'overview'
  | 'terminal'
  | 'files'
  | 'diff'
  | 'browser'
  | 'desktop'
  | 'artifacts'

export interface InitialChatDraft {
  text: string
  files: File[]
}

interface ChatProps {
  conversation: Conversation
  device: Device | null
  /** Projects for the conversation assignment picker. */
  projects: Project[]
  onRunFinished: () => void
  /** The conversation's model changed; the parent keeps its copy in step. */
  onModelChanged?: (model: string | null) => void
  /** The conversation's working directory changed; the parent keeps its copy in step. */
  onCwdChanged?: (cwd: string | null) => void
  /** Plan mode changed; the parent keeps its copy in step. */
  onPlanModeChanged?: (planMode: boolean) => void
  /** Approval mode changed; the parent keeps its copy in step. */
  onApprovalModeChanged?: (approvalMode: ConversationApprovalMode) => void
  /** Computer use changed; the parent keeps its copy in step. */
  onComputerUseChanged?: (computerUse: boolean) => void
  /** My Chrome browser bridge changed; the parent keeps its copy in step. */
  onBrowserBridgeChanged?: (browserBridge: boolean) => void
  /** Per-conversation enabled MCP servers changed (#13). */
  onEnabledMcpServersChanged?: (servers: string[] | null) => void
  /** Per-conversation enabled hub connectors changed. */
  onEnabledConnectorsChanged?: (connectors: string[]) => void
  /** The conversation's title changed; the parent keeps its copy in step. */
  onTitleChanged?: (title: string) => void
  /** The conversation's project changed; the parent keeps its copy in step. */
  onProjectChanged?: (projectId: string | null) => void
  /** Restore an archived conversation (the archived banner's button). */
  onRestoreConversation?: (id: string) => Promise<void>
  /** Signed-in user id, used to filter fork target devices to runnable ones. */
  currentUserId?: string
  /** Workspace governance policy (for sandbox & auto-approval override guidance). */
  orgGovernance?: OrgGovernancePolicy | null
  /** The signed-in user's runnable devices (fork targets and quick device switch). */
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
  /** Prompt/files handed off from NewChatCanvas to auto-send immediately on mount. */
  initialDraft?: InitialChatDraft | null
  /** Called once initialDraft has been consumed. */
  onInitialDraftConsumed?: () => void
  /** Optional right-side workspace tab to open automatically when mounting (e.g. 'artifacts'). */
  initialWorkspaceTab?: WorkspaceRightTab | null
  /** Called once initialWorkspaceTab has been applied. */
  onInitialWorkspaceTabConsumed?: () => void
  /** True when the desktop left sidebar is collapsed. */
  sidebarCollapsed?: boolean
  /** Open or expand the left sidebar. */
  onOpenSidebar?: () => void
  /** Start a brand new conversation pre-targeted at another device. */
  onStartNewChatOnDevice?: (deviceId: string) => void
  /** Open the Devices management view. */
  onOpenDevices?: () => void
  /** Open the Deep Research panel from the composer Tools menu. */
  onOpenResearch?: () => void
  /** Native OS folder dropped onto the desktop app awaiting explicit user confirmation. */
  droppedFolderPath?: string | null
  /** Called once the user confirms or dismisses the dropped folder banner. */
  onDroppedFolderConsumed?: () => void
  /** Called when Chat updates the active device's sandbox policy after user confirmation. */
  onDeviceUpdated?: (device: Device) => void
  /** Device tool availability flags for the right-side Workspace Panel. */
  terminalAvailable?: boolean
  filesAvailable?: boolean
  browserAvailable?: boolean
  desktopAvailable?: boolean
}

interface ToolCallState {
  id: string
  name: string
  args: unknown
  ok?: boolean
  result?: unknown
  autoApproved?: {
    approvalMode: ConversationApprovalMode
    sandboxMode: DeviceSandboxMode
  }
}

interface TurnActivity {
  thinking: string
  tools: ToolCallState[]
}

interface CitationSource {
  title: string
  url: string
  host: string
}

interface ConnectedHubConnector {
  key: string
  slug: string
  name: string
  description: string
}

const WEB_SEARCH_TOOL_NAME_RE = /web[_-]?search/i

function normalizeSafeHttpUrl(raw: string): { url: string; host: string } | null {
  try {
    const cleaned = raw.trim().replace(/[),.;]+$/, '')
    const parsed = new URL(cleaned)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return { url: parsed.toString(), host: parsed.hostname.replace(/^www\./i, '') }
  } catch {
    return null
  }
}

function collectSourcesFromObject(
  value: unknown,
  out: CitationSource[],
  seen: Set<string>,
): void {
  if (!value || out.length >= 10) return
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        collectSourcesFromObject(JSON.parse(trimmed) as unknown, out, seen)
        return
      } catch {
        /* fall through to text parsing */
      }
    }
    const mdLinkRe = /\[([^\]]{1,160})\]\((https?:\/\/[^\s)]+)\)/g
    let match: RegExpExecArray | null
    while ((match = mdLinkRe.exec(trimmed)) !== null && out.length < 10) {
      const safe = normalizeSafeHttpUrl(match[2]!)
      if (!safe || seen.has(safe.url)) continue
      seen.add(safe.url)
      out.push({ title: match[1]!.trim() || safe.host, url: safe.url, host: safe.host })
    }
    const rawUrlRe = /https?:\/\/[^\s<>"')\]]+/g
    while ((match = rawUrlRe.exec(trimmed)) !== null && out.length < 10) {
      const safe = normalizeSafeHttpUrl(match[0]!)
      if (!safe || seen.has(safe.url)) continue
      seen.add(safe.url)
      out.push({ title: safe.host, url: safe.url, host: safe.host })
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectSourcesFromObject(item, out, seen)
      if (out.length >= 10) break
    }
    return
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>
    if (typeof rec.url === 'string') {
      const safe = normalizeSafeHttpUrl(rec.url)
      if (safe && !seen.has(safe.url)) {
        seen.add(safe.url)
        const title =
          typeof rec.title === 'string' && rec.title.trim().length > 0
            ? rec.title.trim().slice(0, 140)
            : safe.host
        out.push({ title, url: safe.url, host: safe.host })
      }
    }
    for (const key of ['results', 'content', 'items', 'sources', 'text', 'output']) {
      if (key in rec && out.length < 10) {
        collectSourcesFromObject(rec[key], out, seen)
      }
    }
  }
}

function extractWebSearchCitations(tools: ToolCallState[]): CitationSource[] {
  const out: CitationSource[] = []
  const seen = new Set<string>()
  for (const tool of tools) {
    if (!WEB_SEARCH_TOOL_NAME_RE.test(tool.name)) continue
    collectSourcesFromObject(tool.result, out, seen)
    if (out.length >= 10) break
  }
  return out
}

type ComputerApprovalState = Extract<StreamEvent, { type: 'computer_use.approval_request' }>

interface PermissionState {
  id: string
  tool: string
  options: { id: string; label: string }[]
  /** Raw tool-call arguments, when the agent reported them (used for diffs). */
  args?: unknown
  /** True when the server marked this non-destructive tool eligible for "Allow for this chat". */
  allowForChatEligible?: boolean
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
  onApprovalModeChanged,
  onComputerUseChanged,
  onBrowserBridgeChanged,
  onEnabledMcpServersChanged,
  onEnabledConnectorsChanged,
  onTitleChanged,
  onProjectChanged,
  onRestoreConversation,
  currentUserId,
  orgGovernance = null,
  ownDevices,
  onForked,
  onCloseEphemeral,
  pendingScreenshotId,
  onPendingScreenshotConsumed,
  highlightMessageId,
  onHighlightConsumed,
  initialDraft = null,
  onInitialDraftConsumed,
  initialWorkspaceTab = null,
  onInitialWorkspaceTabConsumed,
  sidebarCollapsed = false,
  onOpenSidebar,
  onStartNewChatOnDevice,
  onOpenDevices,
  onOpenResearch,
  droppedFolderPath = null,
  onDroppedFolderConsumed,
  onDeviceUpdated,
  terminalAvailable = false,
  filesAvailable = false,
  browserAvailable = false,
  desktopAvailable = false,
}: ChatProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [streamText, setStreamText] = useState('')
  const [thinking, setThinking] = useState('')
  const [tools, setTools] = useState<ToolCallState[]>([])
  const [activityByMessageId, setActivityByMessageId] = useState<Record<string, TurnActivity>>({})
  const thinkingRef = useRef('')
  const toolsRef = useRef<ToolCallState[]>([])
  const autoApprovedByToolCallIdRef = useRef<
    Map<
      string,
      {
        approvalMode: ConversationApprovalMode
        sandboxMode: DeviceSandboxMode
        toolName: string
      }
    >
  >(new Map())
  const autoApprovedSynthCounterRef = useRef(0)
  const pendingActivityRef = useRef<{ optimisticId: string; activity: TurnActivity } | null>(null)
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
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null)
  const [editingText, setEditingText] = useState('')
  const [editingBusy, setEditingBusy] = useState(false)
  const [branchSwitchingId, setBranchSwitchingId] = useState<string | null>(null)
  const [pendingMemories, setPendingMemories] = useState<UserMemory[]>([])
  const [memoryActionBusyId, setMemoryActionBusyId] = useState<string | null>(null)
  const [rememberDialogOpen, setRememberDialogOpen] = useState(false)
  const [rememberDraft, setRememberDraft] = useState('')
  const [rememberCategory, setRememberCategory] = useState<MemoryCategory>('fact')
  const [rememberSaving, setRememberSaving] = useState(false)
  const [rememberError, setRememberError] = useState('')
  const [memoryNotice, setMemoryNotice] = useState('')

  async function refreshPendingMemories() {
    if (conversation.ephemeral || conversation.sharedWithMe) {
      setPendingMemories([])
      return
    }
    try {
      const res = await getMemories()
      setPendingMemories(res.memories.filter((m) => m.source === 'assistant' && !m.enabled))
    } catch {
      /* best-effort inline suggestions */
    }
  }

  useEffect(() => {
    void refreshPendingMemories()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversation.id, conversation.ephemeral, conversation.sharedWithMe])

  async function handleApprovePendingMemory(memory: UserMemory) {
    if (memoryActionBusyId) return
    setMemoryActionBusyId(memory.id)
    try {
      await updateMemory(memory.id, { enabled: true })
      setPendingMemories((prev) => prev.filter((item) => item.id !== memory.id))
      setMemoryNotice('Saved to your cross-chat memory.')
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setMemoryActionBusyId(null)
    }
  }

  async function handleDismissPendingMemory(memory: UserMemory) {
    if (memoryActionBusyId) return
    setMemoryActionBusyId(memory.id)
    try {
      await deleteMemory(memory.id)
      setPendingMemories((prev) => prev.filter((item) => item.id !== memory.id))
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setMemoryActionBusyId(null)
    }
  }

  function openRememberDialog(content: string) {
    const cleaned = content.replace(/```[\s\S]*?```/g, ' ').replace(/\s+/g, ' ').trim()
    setRememberDraft(cleaned.slice(0, MAX_MEMORY_CONTENT_LENGTH))
    setRememberCategory('fact')
    setRememberError('')
    setRememberDialogOpen(true)
  }

  async function handleSaveRememberDialog() {
    if (rememberSaving) return
    const trimmed = rememberDraft.trim()
    if (!trimmed) {
      setRememberError('Enter something to remember.')
      return
    }
    setRememberSaving(true)
    setRememberError('')
    try {
      await createMemory({ content: trimmed, category: rememberCategory })
      setRememberDialogOpen(false)
      setMemoryNotice('Saved to your cross-chat memory.')
    } catch (err) {
      setRememberError(errorMessage(err))
    } finally {
      setRememberSaving(false)
    }
  }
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
  const [approvalMode, setApprovalMode] = useState<ConversationApprovalMode>(
    conversation.approvalMode ?? 'ask',
  )
  const [approvalModeBusy, setApprovalModeBusy] = useState(false)
  const [computerUse, setComputerUse] = useState<boolean>(conversation.computerUse ?? false)
  const [computerUseBusy, setComputerUseBusy] = useState(false)
  const [browserBridge, setBrowserBridge] = useState<boolean>(conversation.browserBridge ?? false)
  const [browserBridgeBusy, setBrowserBridgeBusy] = useState(false)
  const [browserBridgeStatus, setBrowserBridgeStatus] = useState<BrowserBridgeStatus | null>(null)
  const [orgMcps, setOrgMcps] = useState<McpServer[]>([])
  const [enabledMcps, setEnabledMcps] = useState<string[] | null>(
    conversation.enabledMcpServers ?? null,
  )
  const [enabledConnectors, setEnabledConnectors] = useState<string[]>(
    conversation.enabledConnectors ?? [],
  )
  const [connectedHubConnectors, setConnectedHubConnectors] = useState<ConnectedHubConnector[]>([])
  const [mcpPickerOpen, setMcpPickerOpen] = useState(false)
  const [mcpBusy, setMcpBusy] = useState(false)
  const [orgSkills, setOrgSkills] = useState<OrgSkill[]>([])
  const [orgPlugins, setOrgPlugins] = useState<OrgPlugin[]>([])
  const [skillSettings, setSkillSettings] = useState<UserOrgSkillSettings | null>(null)
  const [skillsPickerOpen, setSkillsPickerOpen] = useState(false)
  const [skillsBusy, setSkillsBusy] = useState(false)
  const [projectId, setProjectId] = useState<string | null>(conversation.projectId ?? null)
  const [projectBusy, setProjectBusy] = useState(false)
  const [projectDialogOpen, setProjectDialogOpen] = useState(false)
  const [renameDialogOpen, setRenameDialogOpen] = useState(false)
  const [renameDraft, setRenameDraft] = useState(conversation.title)
  const [renameBusy, setRenameBusy] = useState(false)
  const [devicePopoverOpen, setDevicePopoverOpen] = useState(false)
  const [workspaceOpen, setWorkspaceOpen] = useState(false)
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceRightTab>('overview')
  const [workspaceExpanded, setWorkspaceExpanded] = useState(false)
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null)
  const userClosedArtifactsRef = useRef(false)
  const messagesHydratedForConvRef = useRef<string | null>(null)
  const stored3dHydratedForConvRef = useRef<string | null>(null)
  const seenArtifactIdsRef = useRef<Set<string>>(new Set())
  const seenStored3dIdsRef = useRef<Set<string>>(new Set())
  const turnSeqRef = useRef(0)
  const autoOpenedTurnRef = useRef<number | null>(null)

  const [effort, setEffort] = useState<ComposerEffort>('medium')
  const [responseStyle, setResponseStyle] = useState<ComposerResponseStyle>('normal')
  const [webSearchSettings, setWebSearchSettings] = useState<WebSearchSettingsView | null>(null)
  const [voiceCaps, setVoiceCaps] = useState<VoiceCapabilities>({ serverTtsAvailable: false })
  const [voiceModeEnabled, setVoiceModeEnabled] = useState(false)
  const [folderDropBusy, setFolderDropBusy] = useState(false)
  const [folderDropError, setFolderDropError] = useState('')
  const stableVoiceMessageRef = useRef<{ turnSeq: number; content: string; id: string } | null>(
    null,
  )
  const inputRef = useRef(input)
  inputRef.current = input

  const sidePane = useResizablePane({
    storageKey: 'overseeker-pane-chat-side',
    defaultWidth: 476,
    minWidth: 320,
    maxWidth: 760,
    direction: 'right',
    maxViewportRatio: 0.58,
  })
  function openWorkspaceTab(tab: WorkspaceRightTab) {
    if (tab === 'artifacts') userClosedArtifactsRef.current = false
    setWorkspaceTab(tab)
    setWorkspaceOpen(true)
  }
  function handleCloseWorkspacePanel() {
    if (workspaceTab === 'artifacts') {
      userClosedArtifactsRef.current = true
    }
    setWorkspaceOpen(false)
    setWorkspaceExpanded(false)
  }
  function handleOpenArtifact(artifact: Artifact) {
    userClosedArtifactsRef.current = false
    setSelectedArtifactId(artifact.id)
    setWorkspaceTab('artifacts')
    setWorkspaceOpen(true)
  }
  /** Message currently flashed by a search deep link. */
  const [highlightedId, setHighlightedId] = useState<string | null>(null)
  /** Prompts queued for an offline device (server-side; see docs/offline-queue.md). */
  const [queuedPrompts, setQueuedPrompts] = useState<QueuedPrompt[]>([])
  /** Queue id whose cancel request is in flight. */
  const [queueBusyId, setQueueBusyId] = useState<string | null>(null)
  /** Attachments uploaded for the next prompt (sent with it, then cleared). */
  const [pendingAttachments, setPendingAttachments] = useState<ChatAttachment[]>([])
  const pendingAttachmentsRef = useRef(pendingAttachments)
  pendingAttachmentsRef.current = pendingAttachments
  const [attachError, setAttachError] = useState('')
  const [attaching, setAttaching] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  /** Bump to reload the file tree and git status after a run finishes. */
  const [filesRefreshKey, setFilesRefreshKey] = useState(0)
  /** Bump mid-run when a CAD tool result arrives so stored 3D models refresh immediately. */
  const [stored3dRefreshKey, setStored3dRefreshKey] = useState(0)
  /** Stored 3D CAD artifacts linked to this conversation (synced with ArtifactsPanel & counts). */
  const [stored3dItems, setStored3dItems] = useState<RichArtifactSummary[]>([])
  const stored3dListSeqRef = useRef(0)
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

  // Keep stored 3D CAD artifacts synced for topbar/tab/overview counts and ArtifactsPanel.
  useEffect(() => {
    const seq = ++stored3dListSeqRef.current
    if (conversation.ephemeral) {
      setStored3dItems([])
      stored3dHydratedForConvRef.current = conversation.id
      return
    }
    let cancelled = false
    listRichArtifacts({ kind: 'model3d', conversationId: conversation.id })
      .then((list) => {
        if (!cancelled && seq === stored3dListSeqRef.current) {
          if (stored3dHydratedForConvRef.current !== conversation.id) {
            seenStored3dIdsRef.current = new Set(list.map((item) => item.id))
            stored3dHydratedForConvRef.current = conversation.id
          }
          setStored3dItems(list)
        }
      })
      .catch(() => {
        if (!cancelled && seq === stored3dListSeqRef.current) {
          setStored3dItems([])
        }
      })
    return () => {
      cancelled = true
    }
  }, [conversation.id, conversation.ephemeral, filesRefreshKey, stored3dRefreshKey])

  // Load workspace Web Search settings (best-effort) for the Composer Tools menu.
  useEffect(() => {
    if (conversation.ephemeral || conversation.sharedWithMe) {
      setWebSearchSettings(null)
      return
    }
    let cancelled = false
    getWebSearchSettings()
      .then((loaded) => {
        if (!cancelled) setWebSearchSettings(loaded)
      })
      .catch(() => {
        if (!cancelled) setWebSearchSettings(null)
      })
    return () => {
      cancelled = true
    }
  }, [conversation.orgId, conversation.ephemeral, conversation.sharedWithMe])

  // Check hub server-side TTS capabilities for Voice Mode (falls back to browser speechSynthesis).
  useEffect(() => {
    let cancelled = false
    getVoiceCapabilities()
      .then((caps) => {
        if (!cancelled) setVoiceCaps(caps)
      })
      .catch(() => {
        if (!cancelled) setVoiceCaps({ serverTtsAvailable: false })
      })
    return () => {
      cancelled = true
    }
  }, [])

  // Clear stale dropped-folder error whenever a new drop path arrives or is cleared.
  useEffect(() => {
    setFolderDropError('')
  }, [droppedFolderPath])

  // Sync active artifact selection across streaming -> persisted ID transitions,
  // and auto-open the right-hand Artifacts canvas when a brand-new artifact
  // appears during streaming/completion (respecting explicit user close).
  useEffect(() => {
    if (messagesHydratedForConvRef.current !== conversation.id) return

    if (
      selectedArtifactId &&
      !selectedArtifactId.startsWith('stored3d:') &&
      !artifacts.some((item) => item.id === selectedArtifactId)
    ) {
      const suffixIdx = selectedArtifactId.indexOf('#artifact-')
      if (suffixIdx >= 0) {
        const suffix = selectedArtifactId.slice(suffixIdx)
        const replacement = [...artifacts].reverse().find((item) => item.id.endsWith(suffix))
        if (replacement) {
          setSelectedArtifactId(replacement.id)
        }
      }
    }

    const brandNew: Artifact[] = []
    for (const artifact of artifacts) {
      if (!seenArtifactIdsRef.current.has(artifact.id)) {
        seenArtifactIdsRef.current.add(artifact.id)
        if (isAutoOpenableArtifact(artifact)) {
          brandNew.push(artifact)
        }
      }
    }

    if (brandNew.length === 0) return
    if (turnSeqRef.current === 0 && !running) return
    if (userClosedArtifactsRef.current) return

    const newest = brandNew[brandNew.length - 1]!
    if (autoOpenedTurnRef.current !== turnSeqRef.current) {
      autoOpenedTurnRef.current = turnSeqRef.current
      setSelectedArtifactId(newest.id)
      setWorkspaceTab('artifacts')
      setWorkspaceOpen(true)
    } else if (workspaceOpen && workspaceTab === 'artifacts') {
      setSelectedArtifactId(newest.id)
    }
  }, [artifacts, conversation.id, running, selectedArtifactId, workspaceOpen, workspaceTab])

  // Auto-open Artifacts canvas when a brand-new stored 3D CAD artifact arrives mid-run.
  useEffect(() => {
    if (stored3dHydratedForConvRef.current !== conversation.id) return
    const brandNew: RichArtifactSummary[] = []
    for (const item of stored3dItems) {
      if (!seenStored3dIdsRef.current.has(item.id)) {
        seenStored3dIdsRef.current.add(item.id)
        brandNew.push(item)
      }
    }
    if (brandNew.length === 0) return
    if (userClosedArtifactsRef.current) return
    const newest = brandNew[0]!
    setSelectedArtifactId(`stored3d:${newest.id}`)
    setWorkspaceTab('artifacts')
    setWorkspaceOpen(true)
  }, [stored3dItems, conversation.id])

  // Latest completed assistant message with stable ID across optimistic -> DB reload
  // so Voice Mode speaks each completed assistant turn exactly once.
  const latestAssistantMessage = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i]
      if (msg && msg.role === 'assistant' && !msg.rewound && msg.content.trim().length > 0) {
        const trimmed = msg.content.trim()
        const prev = stableVoiceMessageRef.current
        if (prev && prev.turnSeq === turnSeqRef.current && prev.content === trimmed) {
          return { id: prev.id, content: msg.content }
        }
        const resolved = { turnSeq: turnSeqRef.current, content: trimmed, id: msg.id }
        stableVoiceMessageRef.current = resolved
        return { id: msg.id, content: msg.content }
      }
    }
    return null
  }, [messages])

  const totalArtifactsCount = artifacts.length + stored3dItems.length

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
  // Whether new output should pull the transcript down. The ref is read by the
  // scroll effect; the state only drives the "jump to latest" button.
  const followOutputRef = useRef(true)
  const [followingOutput, setFollowingOutput] = useState(true)
  const [busyNotice, setBusyNotice] = useState(false)

  // Load persisted history whenever the conversation changes.
  useEffect(() => {
    let cancelled = false
    contextFetchGenRef.current += 1
    const contextGen = contextFetchGenRef.current
    setMessages([])
    setStreamText('')
    setThinking('')
    setTools([])
    thinkingRef.current = ''
    toolsRef.current = []
    autoApprovedByToolCallIdRef.current.clear()
    pendingActivityRef.current = null
    setActivityByMessageId({})
    setPermission(null)
    setComputerApproval(null)
    setComputerApprovalNotice('')
    setUsage(null)
    setLastContext(null)
    setLiveContext(null)
    setCompacting(false)
    setPendingSwitch(null)
    setError('')
    setEditingMessageId(null)
    setEditingText('')
    setEditingBusy(false)
    setBranchSwitchingId(null)
    setPlanMode(conversation.planMode ?? false)
    setApprovalMode(conversation.approvalMode ?? 'ask')
    setComputerUse(conversation.computerUse ?? false)
    setBrowserBridge(conversation.browserBridge ?? false)
    setEnabledMcps(conversation.enabledMcpServers ?? null)
    setEnabledConnectors(conversation.enabledConnectors ?? [])
    setMcpPickerOpen(false)
    setWorkspaceOpen(false)
    setWorkspaceExpanded(false)
    setSelectedArtifactId(null)
    userClosedArtifactsRef.current = false
    messagesHydratedForConvRef.current = null
    stored3dHydratedForConvRef.current = null
    seenArtifactIdsRef.current = new Set()
    seenStored3dIdsRef.current = new Set()
    turnSeqRef.current = 0
    autoOpenedTurnRef.current = null
    stableVoiceMessageRef.current = null
    setEffort('medium')
    setResponseStyle('normal')
    streamTextRef.current = ''
    runningRef.current = false
    setRunning(false)

    const isEphemeral = conversation.ephemeral === true
    ;(isEphemeral ? listEphemeralMessages(conversation.id) : listMessages(conversation.id))
      .then((loaded) => {
        if (!cancelled) {
          seenArtifactIdsRef.current = new Set(
            extractArtifactsFromMessages(loaded).map((item) => item.id),
          )
          messagesHydratedForConvRef.current = conversation.id
          setMessages(loaded)
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          messagesHydratedForConvRef.current = conversation.id
          setError(errorMessage(err))
        }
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

  // Same for tool approval mode.
  useEffect(() => {
    setApprovalMode(conversation.approvalMode ?? 'ask')
  }, [conversation.id, conversation.approvalMode])

  // Same for Chrome extension bridge.
  useEffect(() => {
    setBrowserBridge(conversation.browserBridge ?? false)
  }, [conversation.id, conversation.browserBridge])

  // Check whether the user has a paired Chrome extension so the composer only
  // offers the "My Chrome" toggle when relevant.
  useEffect(() => {
    if (conversation.ephemeral || conversation.sharedWithMe) {
      setBrowserBridgeStatus(null)
      return
    }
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
  }, [conversation.orgId, conversation.ephemeral, conversation.sharedWithMe])

  // Same for the project picker.
  useEffect(() => {
    setProjectId(conversation.projectId ?? null)
  }, [conversation.id, conversation.projectId])

  async function handleSaveRename() {
    if (renameBusy || conversation.ephemeral || conversation.sharedWithMe) return
    const trimmed = renameDraft.trim()
    if (!trimmed) return
    setRenameBusy(true)
    try {
      const updated = await updateConversation(conversation.id, { title: trimmed })
      onTitleChanged?.(updated.title)
      setRenameDialogOpen(false)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setRenameBusy(false)
    }
  }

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

  async function handleApprovalModeChange(next: ConversationApprovalMode) {
    if (approvalModeBusy || running || conversation.ephemeral || conversation.sharedWithMe) return
    const previous = approvalMode
    if (next === previous) return
    setApprovalModeBusy(true)
    setApprovalMode(next)
    try {
      const updated = await updateConversation(conversation.id, { approvalMode: next })
      const resolved = updated.approvalMode ?? 'ask'
      setApprovalMode(resolved)
      onApprovalModeChanged?.(resolved)
    } catch (err) {
      setApprovalMode(previous)
      setError(errorMessage(err))
    } finally {
      setApprovalModeBusy(false)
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

  async function handleToggleConnector(connectorKey: string) {
    if (mcpBusy || running || conversation.ephemeral) return
    const currentSet = new Set(enabledConnectors)
    if (currentSet.has(connectorKey)) currentSet.delete(connectorKey)
    else currentSet.add(connectorKey)
    const nextList = [...currentSet]
    const prev = enabledConnectors
    setMcpBusy(true)
    setEnabledConnectors(nextList)
    try {
      const updated = await updateConversation(conversation.id, {
        enabledConnectors: nextList,
      })
      const saved = updated.enabledConnectors ?? []
      setEnabledConnectors(saved)
      onEnabledConnectorsChanged?.(saved)
    } catch (err) {
      setEnabledConnectors(prev)
      setError(errorMessage(err))
    } finally {
      setMcpBusy(false)
    }
  }

  useEffect(() => {
    setEnabledConnectors(conversation.enabledConnectors ?? [])
  }, [conversation.id, conversation.enabledConnectors])

  useEffect(() => {
    if (conversation.ephemeral) {
      setConnectedHubConnectors([])
      return
    }
    let active = true
    Promise.all([
      getActivepiecesStatus().catch(() => null),
      listOAuthConnectors().catch(() => null),
    ]).then(([ap, oauth]) => {
      if (!active) return
      const list: ConnectedHubConnector[] = []
      if (ap?.orgConfig.enabled && ap.connection.configured) {
        list.push({
          key: 'activepieces',
          slug: 'activepieces',
          name: 'Activepieces',
          description: 'Self-hosted connector hub via hub MCP proxy',
        })
      }
      for (const app of oauth?.apps ?? []) {
        const isNative = isNativeOAuthConnectorProvider(app.provider)
        if (app.enabled && app.connection.connected && (app.mcpUrl || isNative)) {
          const preset = findOAuthConnectorPreset(app.provider)
          list.push({
            key: `oauth:${app.id}`,
            slug: app.slug,
            name: app.name,
            description:
              isNative && !app.mcpUrl && preset
                ? `${preset.builtInToolsSummary} via hub MCP proxy`
                : 'OAuth connector via hub MCP proxy',
          })
        }
      }
      setConnectedHubConnectors(list)
    })
    return () => {
      active = false
    }
  }, [conversation.orgId, conversation.ephemeral])

  useEffect(() => {
    if (!initialWorkspaceTab) return
    setWorkspaceTab(initialWorkspaceTab)
    setWorkspaceOpen(true)
    onInitialWorkspaceTabConsumed?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialWorkspaceTab])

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
      if (enabled && desktopAvailable) openWorkspaceTab('desktop')
    } catch (err) {
      setComputerUse(previous)
      setError(errorMessage(err))
    } finally {
      setComputerUseBusy(false)
    }
  }

  async function handleBrowserBridgeChange(next: boolean) {
    // Turning off works mid-run to immediately revoke the run's live Chrome
    // bridge grant; turning on applies to the next run.
    if (browserBridgeBusy || (running && next) || conversation.ephemeral) return
    const previous = browserBridge
    if (next === previous) return
    setBrowserBridgeBusy(true)
    setBrowserBridge(next)
    try {
      const updated = await updateConversation(conversation.id, { browserBridge: next })
      const enabled = updated.browserBridge ?? false
      setBrowserBridge(enabled)
      onBrowserBridgeChanged?.(enabled)
      if (enabled) {
        getBrowserBridgeStatus()
          .then((loaded) => setBrowserBridgeStatus(loaded))
          .catch(() => {})
      }
    } catch (err) {
      setBrowserBridge(previous)
      setError(errorMessage(err))
    } finally {
      setBrowserBridgeBusy(false)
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

  function setFollowOutput(follow: boolean) {
    followOutputRef.current = follow
    setFollowingOutput(follow)
  }

  // Keep the transcript pinned to the bottom while content streams in, unless
  // the reader has scrolled up. Skipped while a search deep link is pending: the highlight effect
  // below owns the scroll position until it has landed on the message.
  useEffect(() => {
    if (highlightMessageId || !followOutputRef.current) return
    bottomRef.current?.scrollIntoView({ block: 'end' })
  }, [messages, streamText, thinking, tools, permission, computerApproval, highlightMessageId])

  // Search deep link: once the history containing the target message has
  // loaded, scroll it into view, flash it, and hand the scroll back.
  useEffect(() => {
    if (!highlightMessageId || messages.length === 0) return
    const element = document.getElementById(`message-${highlightMessageId}`)
    if (!element) return
    setFollowOutput(false)
    element.scrollIntoView({ block: 'center' })
    setHighlightedId(highlightMessageId)
    onHighlightConsumed?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highlightMessageId, messages])

  async function reloadMessages() {
    try {
      const loaded = await listMessages(conversation.id)
      setMessages(loaded)
      const pending = pendingActivityRef.current
      if (pending) {
        const lastAssistant = [...loaded].reverse().find((m) => m.role === 'assistant')
        if (lastAssistant) {
          setActivityByMessageId((prev) => {
            const next = { ...prev }
            delete next[pending.optimisticId]
            next[lastAssistant.id] = pending.activity
            return next
          })
          pendingActivityRef.current = null
        }
      }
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
    setBusyNotice(false)
    closeStreamRef.current?.()
    closeStreamRef.current = null

    const streamed = streamTextRef.current
    // Synthesize visible tool rows for any auto-approved permissions whose tool.call never arrived.
    if (autoApprovedByToolCallIdRef.current.size > 0) {
      const synthesized: ToolCallState[] = []
      for (const [toolCallId, entry] of autoApprovedByToolCallIdRef.current.entries()) {
        if (!toolsRef.current.some((t) => t.id === toolCallId)) {
          synthesized.push({
            id:
              toolCallId ||
              `auto-approved-${Date.now()}-${++autoApprovedSynthCounterRef.current}`,
            name: entry.toolName || 'tool',
            args: {},
            ok: true,
            autoApproved: {
              approvalMode: entry.approvalMode,
              sandboxMode: entry.sandboxMode,
            },
          })
        }
      }
      autoApprovedByToolCallIdRef.current.clear()
      if (synthesized.length > 0) {
        toolsRef.current = [...toolsRef.current, ...synthesized]
        setTools(toolsRef.current)
      }
    }
    const capturedActivity: TurnActivity = {
      thinking: thinkingRef.current,
      tools: toolsRef.current,
    }
    const hasActivity = capturedActivity.thinking.length > 0 || capturedActivity.tools.length > 0
    if (streamed.trim().length > 0) {
      const optimisticAssistantId = `local-assistant-${Date.now()}`
      setMessages((current) => [
        ...current,
        {
          id: optimisticAssistantId,
          conversationId: conversation.id,
          role: 'assistant',
          content: streamed,
          createdAt: new Date().toISOString(),
        },
      ])
      if (hasActivity) {
        setActivityByMessageId((prev) => ({
          ...prev,
          [optimisticAssistantId]: capturedActivity,
        }))
        pendingActivityRef.current = {
          optimisticId: optimisticAssistantId,
          activity: capturedActivity,
        }
        thinkingRef.current = ''
        toolsRef.current = []
        autoApprovedByToolCallIdRef.current.clear()
        setThinking('')
        setTools([])
      }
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
    void refreshPendingMemories()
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
        thinkingRef.current += event.text
        setThinking(thinkingRef.current)
        break
      case 'tool.call': {
        const pendingAuto = autoApprovedByToolCallIdRef.current.get(event.id)
        if (pendingAuto) autoApprovedByToolCallIdRef.current.delete(event.id)
        toolsRef.current = [
          ...toolsRef.current,
          {
            id: event.id,
            name: event.name,
            args: event.args,
            ...(pendingAuto
              ? {
                  autoApproved: {
                    approvalMode: pendingAuto.approvalMode,
                    sandboxMode: pendingAuto.sandboxMode,
                  },
                }
              : {}),
          },
        ]
        setTools(toolsRef.current)
        break
      }
      case 'tool.result': {
        const matchingTool = toolsRef.current.find((tool) => tool.id === event.id)
        toolsRef.current = toolsRef.current.map((tool) =>
          tool.id === event.id ? { ...tool, ok: event.ok, result: event.result } : tool,
        )
        setTools(toolsRef.current)
        if (
          event.ok !== false &&
          matchingTool &&
          /(?:cad_run_build123d|cad_ingest_model|overseeker[_-]?cad)/i.test(matchingTool.name)
        ) {
          setStored3dRefreshKey((key) => key + 1)
        }
        break
      }
      case 'permission.auto_approved': {
        const info = { approvalMode: event.approvalMode, sandboxMode: event.sandboxMode }
        const toolCallId = (event.toolCallId ?? '').trim()
        const matched =
          toolCallId.length > 0 && toolsRef.current.some((tool) => tool.id === toolCallId)
        if (matched) {
          toolsRef.current = toolsRef.current.map((tool) =>
            tool.id === toolCallId ? { ...tool, autoApproved: info } : tool,
          )
          setTools(toolsRef.current)
        } else if (toolCallId.length > 0) {
          autoApprovedByToolCallIdRef.current.set(toolCallId, {
            ...info,
            toolName: event.tool || 'tool',
          })
        } else {
          const synthId = `auto-approved-${Date.now()}-${++autoApprovedSynthCounterRef.current}`
          toolsRef.current = [
            ...toolsRef.current,
            {
              id: synthId,
              name: event.tool || 'tool',
              args: {},
              ok: true,
              autoApproved: info,
            },
          ]
          setTools(toolsRef.current)
        }
        break
      }
      case 'permission.request':
        setPermission({
          id: event.id,
          tool: event.tool,
          options: event.options,
          args: event.args,
          allowForChatEligible: event.allowForChatEligible === true,
        })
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

  function handleStartEditUserMessage(message: ChatMessage) {
    if (running || conversation.ephemeral || conversation.sharedWithMe || conversation.archivedAt) return
    setError('')
    setEditingMessageId(message.id)
    setEditingText(message.content)
  }

  function handleCancelEditUserMessage() {
    if (editingBusy) return
    setEditingMessageId(null)
    setEditingText('')
  }

  async function handleSubmitBranchEdit(message: ChatMessage) {
    if (
      running ||
      editingBusy ||
      conversation.ephemeral ||
      conversation.sharedWithMe ||
      conversation.archivedAt
    ) {
      return
    }
    const nextText = editingText.trim()
    const attachmentIds = message.attachments?.map((a) => a.id) ?? []
    if (!nextText && attachmentIds.length === 0) return
    setError('')
    setEditingBusy(true)
    try {
      await branchConversationMessage(conversation.id, message.id, nextText, attachmentIds)
      setEditingMessageId(null)
      setEditingText('')
      const idx = messages.findIndex((m) => m.id === message.id)
      if (idx >= 0) setMessages((current) => current.slice(0, idx))
      void reloadCheckpoints()
      await submitPromptText(nextText, message.attachments ?? [], {
        alreadyStarted: true,
      })
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setEditingBusy(false)
    }
  }

  async function handleSelectBranch(targetMessageId: string) {
    if (
      running ||
      branchSwitchingId !== null ||
      conversation.ephemeral ||
      conversation.sharedWithMe
    ) {
      return
    }
    setError('')
    setBranchSwitchingId(targetMessageId)
    try {
      const result = await selectConversationBranch(conversation.id, targetMessageId)
      setEditingMessageId(null)
      setEditingText('')
      setMessages(result.messages)
      void reloadCheckpoints()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBranchSwitchingId(null)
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

  // Auto-send prompt + files handed off from NewChatCanvas on first mount.
  const consumedDraftRef = useRef<InitialChatDraft | null>(null)
  const onInitialDraftConsumedRef = useRef(onInitialDraftConsumed)
  onInitialDraftConsumedRef.current = onInitialDraftConsumed
  useEffect(() => {
    if (!initialDraft || consumedDraftRef.current === initialDraft) return
    consumedDraftRef.current = initialDraft
    let cancelled = false
    void (async () => {
      try {
        const uploaded: ChatAttachment[] = []
        if (!conversation.ephemeral && initialDraft.files.length > 0) {
          setAttaching(true)
          for (const file of initialDraft.files) {
            const att = await uploadAttachment(conversation.id, file)
            if (!cancelled) uploaded.push(att)
          }
          if (!cancelled) setAttaching(false)
        }
        if (!cancelled && (initialDraft.text.trim() || uploaded.length > 0)) {
          await submitPromptText(initialDraft.text.trim(), uploaded)
        }
      } catch (err: unknown) {
        if (!cancelled) {
          setAttaching(false)
          setError(errorMessage(err))
        }
      } finally {
        onInitialDraftConsumedRef.current?.()
      }
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialDraft, conversation.id])

  // Auto-size textarea smoothly up to 180px.
  useEffect(() => {
    const el = composerRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`
  }, [input])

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
    const action = composerSubmitAction({
      text,
      attachmentCount: attachments.length,
      running: runningRef.current,
    })
    if (action === 'busy') setBusyNotice(true)
    if (action !== 'send') return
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

    setFollowOutput(true)
    setError('')
    thinkingRef.current = ''
    toolsRef.current = []
    autoApprovedByToolCallIdRef.current.clear()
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
    turnSeqRef.current += 1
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
          { effort, responseStyle },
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

  async function handlePermission(optionId: string, options?: { allowForChat?: boolean }) {
    const request = permission
    if (!request) return
    setPermission(null)
    try {
      if (conversation.ephemeral) {
        await respondEphemeralPermission(conversation.id, request.id, optionId)
      } else {
        await respondPermission(conversation.id, request.id, optionId, options)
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

  // Slash-command picker (saved prompts, org skills, and org plugins): open
  // while the whole composer draft is `/` plus trigger characters.
  const slashQuery = slashCommandQuery(input)
  const slashMatches: SlashCompletionItem[] =
    slashQuery === null
      ? []
      : filterSlashCompletions(slashQuery, {
          prompts: availablePrompts,
          skills: orgSkills,
          plugins: orgPlugins,
        })
  const slashOpen = slashQuery !== null && slashMatches.length > 0 && slashDismissedFor !== input
  const slashActive = slashMatches[Math.min(slashIndex, Math.max(0, slashMatches.length - 1))]

  const [atIndex, setAtIndex] = useState(0)
  const [atDismissedFor, setAtDismissedFor] = useState('')
  const atMatch = /(?:^|\s)@([a-zA-Z0-9_-]*)$/.exec(input)
  const atQuery = atMatch ? (atMatch[1] ?? '').toLowerCase() : null
  const atMatches: AtMentionItem[] =
    atQuery === null || slashOpen
      ? []
      : filterAtMentions(atQuery, {
          skills: orgSkills,
          plugins: orgPlugins,
          mcps: orgMcps,
          connectors: connectedHubConnectors,
        })
  const atOpen = atQuery !== null && atMatches.length > 0 && atDismissedFor !== input
  const atActive = atMatches[Math.min(atIndex, Math.max(0, atMatches.length - 1))]

  function selectAtMention(item: AtMentionItem) {
    if (!atMatch) return
    const matchText = atMatch[0]
    const atPos = input.length - matchText.length + matchText.indexOf('@')
    const next = `${input.slice(0, atPos)}@${item.slug} `
    setInput(next)
    setAtIndex(0)
    setAtDismissedFor('')
    requestAnimationFrame(() => composerRef.current?.focus())
  }

  useEffect(() => {
    setSlashIndex(0)
  }, [slashQuery])

  /**
   * Apply a `/` completion: saved prompts expand their body (selecting the first
   * `{{variable}}` placeholder), while skills and plugins insert `/slug ` so
   * both Overseeker's skill prompt block and OpenCode's native command/skill
   * discovery trigger cleanly.
   */
  function selectSlashItem(item: SlashCompletionItem) {
    if (item.kind === 'prompt') {
      setInput(item.prompt.body)
      setSlashIndex(0)
      const placeholder = firstPromptPlaceholder(item.prompt.body)
      requestAnimationFrame(() => {
        const textarea = composerRef.current
        if (!textarea) return
        textarea.focus()
        if (placeholder) textarea.setSelectionRange(placeholder.start, placeholder.end)
      })
      return
    }
    setInput(`/${item.slug} `)
    setSlashIndex(0)
    requestAnimationFrame(() => composerRef.current?.focus())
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
        selectSlashItem(slashActive)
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
        selectAtMention(atActive)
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
  const hasMcpOrConnectors =
    visibleMcps.length + deletedMcps.length + connectedHubConnectors.length > 0
  const activeToolsCount = (enabledMcps ?? []).length + enabledConnectors.length
  const totalToolsCount = mcpCountable.length + connectedHubConnectors.length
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


  const activeProjectName = projectId
    ? (projects.find((project) => project.id === projectId)?.name ?? null)
    : null
  const activeMode: 'standard' | 'plan' | 'computer_use' = planMode
    ? 'plan'
    : computerUse
      ? 'computer_use'
      : 'standard'
  const activeModeLabel =
    activeMode === 'plan'
      ? 'Plan'
      : activeMode === 'computer_use'
        ? 'Computer use'
        : 'Standard'
  const canPickFolder =
    conversation.harness === 'opencode' &&
    (device?.kind === 'open-terminal' || device?.kind === 'local')
  const canShowFilesTab = Boolean(device && (filesAvailable || device.kind === 'open-terminal'))
  const canShowDiffTab = Boolean(device && (device.kind === 'open-terminal' || device.kind === 'local'))

  const canBindWorkingFolder = Boolean(
    !conversation.ephemeral &&
      !conversation.sharedWithMe &&
      !conversation.archivedAt &&
      canPickFolder,
  )
  const canBindWorkspaceSandbox = Boolean(
    canBindWorkingFolder &&
      device &&
      device.kind === 'open-terminal' &&
      isOwnedDevice(device, currentUserId) &&
      !device.disconnectedAt,
  )

  const webSearchConfigured = Boolean(
    webSearchSettings && webSearchSettings.provider !== 'disabled',
  )
  const browserTtsAvailable =
    typeof window !== 'undefined' &&
    typeof window.speechSynthesis !== 'undefined' &&
    typeof SpeechSynthesisUtterance !== 'undefined'
  const voiceModeAvailable = voiceCaps.serverTtsAvailable || browserTtsAvailable

  const composerConnectors: ComposerConnectorItem[] = [
    ...visibleMcps.map((srv) => {
      const target = srv.type === 'local' ? (srv.command ?? []).join(' ') : (srv.url ?? '')
      const unavailable = mcpRemoteDevice ? undefined : srv.hubLocalUnavailableReason
      return {
        id: `mcp:${srv.name}`,
        name: srv.displayName ?? srv.name,
        description: mcpRemoteDevice
          ? 'Managed on device (Settings → Skills & plugins)'
          : `${srv.type}${target ? ` · ${target.length > 44 ? `${target.slice(0, 44)}…` : target}` : ''}`,
        enabled: (enabledMcps ?? []).includes(srv.name),
        disabled: mcpRemoteDevice || conversation.harness !== 'opencode',
        unavailableReason: unavailable,
      }
    }),
    ...deletedMcps.map((name) => ({
      id: `mcp:${name}`,
      name,
      description: 'Definition deleted — switch off to run',
      enabled: true,
      disabled: conversation.harness !== 'opencode',
    })),
    ...connectedHubConnectors.map((conn) => ({
      id: `connector:${conn.key}`,
      name: conn.name,
      description: conn.description,
      enabled: enabledConnectors.includes(conn.key),
    })),
  ]

  async function handleToggleComposerConnector(id: string) {
    if (id.startsWith('mcp:')) {
      await handleToggleMcpServer(id.slice(4))
    } else if (id.startsWith('connector:')) {
      await handleToggleConnector(id.slice(10))
    }
  }

  function handleVoiceTranscript(spoken: string, options: { autoSend: boolean }) {
    const trimmed = spoken.trim()
    if (!trimmed) return
    if (options.autoSend && !runningRef.current && !conversation.archivedAt) {
      const currentDraft = inputRef.current.trim()
      const combined = currentDraft ? `${currentDraft} ${trimmed}` : trimmed
      const currentAttachments = pendingAttachmentsRef.current
      setInput('')
      setPendingAttachments([])
      void submitPromptText(combined, currentAttachments)
      return
    }
    setInput((prev) => (prev.trim() ? `${prev.replace(/\s+$/, '')} ${trimmed}` : trimmed))
    requestAnimationFrame(() => composerRef.current?.focus())
  }

  async function handleConfirmDroppedFolder(withSandbox: boolean) {
    if (!droppedFolderPath || folderDropBusy || running) return
    setFolderDropBusy(true)
    setFolderDropError('')
    try {
      if (withSandbox && device && canBindWorkspaceSandbox) {
        const resolvedNetwork: DeviceSandboxNetwork =
          device.sandbox?.mode !== 'none' &&
          (device.sandbox?.network === 'none' || device.sandbox?.network === 'full')
            ? device.sandbox.network
            : 'full'
        const updatedDevice = await updateDevice(device.id, {
          sandbox: {
            mode: 'workspace',
            backend: device.sandbox?.backend ?? 'auto',
            network: resolvedNetwork,
            workspaceRoot: droppedFolderPath,
          },
        })
        onDeviceUpdated?.(updatedDevice)
      }
      const updatedConv = await updateConversation(conversation.id, { cwd: droppedFolderPath })
      const resolvedPath = updatedConv.cwd ?? droppedFolderPath
      setCwd(resolvedPath)
      onCwdChanged?.(resolvedPath)
      onDroppedFolderConsumed?.()
    } catch (err: unknown) {
      setFolderDropError(errorMessage(err))
    } finally {
      setFolderDropBusy(false)
    }
  }

  async function handleSelectMode(nextMode: 'standard' | 'plan' | 'computer_use') {
    if (nextMode === activeMode) return
    if (nextMode === 'plan') {
      if (computerUse) await handleComputerUseChange(false)
      await handlePlanModeChange(true)
    } else if (nextMode === 'computer_use') {
      if (planMode) await handlePlanModeChange(false)
      await handleComputerUseChange(true)
    } else {
      if (planMode) await handlePlanModeChange(false)
      if (computerUse) await handleComputerUseChange(false)
    }
  }

  function triggerMarkdownExport() {
    const anchor = document.createElement('a')
    anchor.href = conversationExportUrl(conversation.id)
    anchor.download = ''
    document.body.appendChild(anchor)
    anchor.click()
    document.body.removeChild(anchor)
  }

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
            <span className="chat-topbar-device">{device?.name ?? 'Unknown device'}</span>
            <span className="chat-topbar-sep" aria-hidden="true">/</span>
            <h1 className="chat-topbar-title">{conversation.title}</h1>
          </span>
          {running ? (
            <span className="chat-status" title="Agent run in progress">
              <span className="dot online" aria-hidden="true" />
              <span className="muted small">running</span>
            </span>
          ) : null}
          {conversation.ephemeral ? <Tag tone="accent">Temporary</Tag> : null}
          {conversation.sharedWithMe ? <Tag tone="neutral">Shared</Tag> : null}
          {conversation.archivedAt ? <Tag tone="warn">Archived</Tag> : null}
        </div>

        <div className="chat-topbar-right">
          <DropdownMenu
            align="end"
            side="bottom"
            ariaLabel="Conversation options"
            trigger={
              <button
                type="button"
                className="chat-topbar-btn"
                aria-label="Conversation options"
                title="Conversation options (context, folder, project, MCPs, export)"
              >
                <svg
                  viewBox="0 0 24 24"
                  width="18"
                  height="18"
                  fill="currentColor"
                  aria-hidden="true"
                >
                  <circle cx="5" cy="12" r="1.7" />
                  <circle cx="12" cy="12" r="1.7" />
                  <circle cx="19" cy="12" r="1.7" />
                </svg>
              </button>
            }
          >
            {conversation.harness === 'opencode' ? (
              <DropdownMenuItem onSelect={() => setInspectorOpen(true)}>
                Inspect context ({meter.text})
              </DropdownMenuItem>
            ) : null}
            {canPickFolder && device && !conversation.ephemeral ? (
              <DropdownMenuItem
                disabled={cwdBusy || running}
                onSelect={() => setFolderPickerOpen(true)}
              >
                Working folder…
              </DropdownMenuItem>
            ) : null}
            {!conversation.ephemeral && !conversation.sharedWithMe ? (
              <DropdownMenuItem
                disabled={renameBusy}
                onSelect={() => {
                  setRenameDraft(conversation.title)
                  setRenameDialogOpen(true)
                }}
              >
                Rename conversation…
              </DropdownMenuItem>
            ) : null}
            {!conversation.ephemeral && !conversation.sharedWithMe ? (
              <DropdownMenuItem
                disabled={projectBusy || running}
                onSelect={() => setProjectDialogOpen(true)}
              >
                Project{activeProjectName ? `: ${activeProjectName}` : '…'}
              </DropdownMenuItem>
            ) : null}
            {!conversation.ephemeral && hasMcpOrConnectors ? (
              <DropdownMenuItem
                disabled={running || mcpBusy}
                onSelect={() => setMcpPickerOpen(true)}
              >
                MCP &amp; connectors ({planMode ? 'off in plan' : `${activeToolsCount}/${totalToolsCount}`})
              </DropdownMenuItem>
            ) : null}
            {orgSkillItems.length > 0 && skillSettings ? (
              <DropdownMenuItem
                disabled={running || skillsBusy}
                onSelect={() => setSkillsPickerOpen(true)}
              >
                Org skills (
                {skillSettings.enabled
                  ? `${orgSkillItems.filter((s) => !skillSettings.disabledSlugs.includes(s.slug)).length}/${orgSkillItems.length}`
                  : 'off'}
                )
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuSeparator />
            {!conversation.ephemeral ? (
              <DropdownMenuItem onSelect={triggerMarkdownExport}>
                Export (.md)
              </DropdownMenuItem>
            ) : null}
            {conversation.ephemeral && onCloseEphemeral ? (
              <DropdownMenuItem danger onSelect={onCloseEphemeral}>
                Close &amp; discard
              </DropdownMenuItem>
            ) : null}
          </DropdownMenu>

          <Tooltip
            content={
              workspaceOpen
                ? 'Hide workspace panel'
                : 'Open workspace panel (Overview, Terminal, Files, Diff, Browser, Desktop, Artifacts)'
            }
            side="bottom"
          >
            <button
              type="button"
              className={workspaceOpen ? 'chat-topbar-btn active' : 'chat-topbar-btn'}
              aria-label="Toggle workspace panel"
              aria-pressed={workspaceOpen}
              onClick={() => {
                if (workspaceOpen) {
                  handleCloseWorkspacePanel()
                } else {
                  userClosedArtifactsRef.current = false
                  setWorkspaceOpen(true)
                }
              }}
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
                <path d="M15 4v16" />
              </svg>
              {totalArtifactsCount > 0 ? (
                <span className="chat-topbar-count" aria-hidden="true">
                  {totalArtifactsCount}
                </span>
              ) : null}
            </button>
          </Tooltip>
        </div>
      </header>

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
          Mission Control, and it&apos;s gone when closed. Only token usage counts persist.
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
      {compacting ? (
        <Banner tone="accent" role="status" className="chat-banner">
          Compacting this run&apos;s context…
        </Banner>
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
        className={
          workspaceOpen && workspaceExpanded
            ? 'chat-main workspace-expanded'
            : workspaceOpen
              ? 'chat-main sidepanel-open'
              : 'chat-main'
        }
        style={{ '--chat-side-width': `${sidePane.width}px` } as CSSProperties}
      >
      <div className="chat-column">
      <div
        className="chat-scroll"
        onScroll={(event) => {
          const follow = isNearBottom(event.currentTarget)
          if (follow !== followOutputRef.current) setFollowOutput(follow)
        }}
      >
        <div className="chat-scroll-inner">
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
                        <button
                          type="button"
                          className="ghost small"
                          title="Save a fact or preference from this message to cross-chat memory"
                          onClick={() => openRememberDialog(message.content)}
                        >
                          Remember
                        </button>
                      ) : null}
                      {canEditOrRegenerate ? (
                        message.role === 'user' ? (
                          <button
                            type="button"
                            className="ghost small"
                            title="Edit this message into a new branch"
                            disabled={editingBusy || branchSwitchingId !== null}
                            onClick={() => handleStartEditUserMessage(message)}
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
                {message.role === 'assistant' && activityByMessageId[message.id] ? (
                  <div className="msg-activity">
                    {activityByMessageId[message.id]!.thinking.length > 0 ? (
                      <details className="thinking">
                        <summary>Thinking</summary>
                        <pre>{activityByMessageId[message.id]!.thinking}</pre>
                      </details>
                    ) : null}
                    {activityByMessageId[message.id]!.tools.map((tool) => (
                      <details key={tool.id} className="tool">
                        <summary>
                          {tool.name}
                          {tool.autoApproved ? (
                            <Tag
                              tone="neutral"
                              title={`Auto-approved (${tool.autoApproved.approvalMode}, ${tool.autoApproved.sandboxMode} sandbox)`}
                            >
                              Auto-approved
                            </Tag>
                          ) : null}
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
                  </div>
                ) : null}
                {editingMessageId === message.id && message.role === 'user' ? (
                  <div className="msg-branch-editor">
                    <Textarea
                      className="msg-branch-textarea"
                      aria-label="Edit message to branch"
                      rows={3}
                      value={editingText}
                      disabled={editingBusy}
                      autoFocus
                      onChange={(event) => setEditingText(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') {
                          event.preventDefault()
                          handleCancelEditUserMessage()
                        } else if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                          event.preventDefault()
                          void handleSubmitBranchEdit(message)
                        }
                      }}
                    />
                    <div className="msg-branch-editor-actions">
                      <span className="muted small">
                        Creates a new branch; earlier turns stay intact.
                      </span>
                      <ButtonGroup>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={editingBusy}
                          onClick={handleCancelEditUserMessage}
                        >
                          Cancel
                        </Button>
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={
                            editingBusy ||
                            (!editingText.trim() &&
                              (!message.attachments || message.attachments.length === 0))
                          }
                          onClick={() => void handleSubmitBranchEdit(message)}
                        >
                          {editingBusy ? 'Branching…' : 'Save & branch'}
                        </Button>
                      </ButtonGroup>
                    </div>
                  </div>
                ) : (
                  <div className={message.role === 'assistant' ? 'msg-content msg-markdown' : 'msg-content'}>
                    {message.role === 'assistant' ? (
                      <MarkdownView
                        source={message.content}
                        artifacts={artifacts}
                        activeArtifactId={
                          workspaceOpen && workspaceTab === 'artifacts' ? selectedArtifactId : null
                        }
                        onOpenArtifact={handleOpenArtifact}
                        onDownloadArtifact={downloadArtifactFile}
                        collapseArtifacts
                        streaming={false}
                        messageId={message.id}
                      />
                    ) : (
                      message.content
                    )}
                    {message.attachments && message.attachments.length > 0 ? (
                      <MessageAttachments
                        attachments={message.attachments}
                        conversationId={conversation.id}
                      />
                    ) : null}
                  </div>
                )}
                {message.branchCount &&
                message.branchCount > 1 &&
                message.siblingMessageIds &&
                message.branchIndex !== undefined ? (
                  <div className="msg-branch-bar" role="group" aria-label="Message branches">
                    {!conversation.sharedWithMe && !conversation.ephemeral ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="msg-branch-btn"
                        aria-label="Previous branch"
                        disabled={
                          running ||
                          branchSwitchingId !== null ||
                          message.branchIndex <= 0
                        }
                        onClick={() => {
                          const prevId = message.siblingMessageIds?.[message.branchIndex! - 1]
                          if (prevId) void handleSelectBranch(prevId)
                        }}
                      >
                        ‹
                      </Button>
                    ) : null}
                    <span className="msg-branch-counter" aria-live="polite">
                      {message.branchIndex + 1} / {message.branchCount}
                    </span>
                    {!conversation.sharedWithMe && !conversation.ephemeral ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="msg-branch-btn"
                        aria-label="Next branch"
                        disabled={
                          running ||
                          branchSwitchingId !== null ||
                          message.branchIndex >= message.branchCount - 1
                        }
                        onClick={() => {
                          const nextId = message.siblingMessageIds?.[message.branchIndex! + 1]
                          if (nextId) void handleSelectBranch(nextId)
                        }}
                      >
                        ›
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {message.role === 'assistant' && activityByMessageId[message.id]
                  ? (() => {
                      const sources = extractWebSearchCitations(
                        activityByMessageId[message.id]!.tools,
                      )
                      if (sources.length === 0) return null
                      return (
                        <div className="msg-sources" aria-label="Sources">
                          <span className="msg-sources-label">Sources</span>
                          {sources.map((src, idx) => (
                            <a
                              key={src.url}
                              href={src.url}
                              target="_blank"
                              rel="noreferrer noopener"
                              className="msg-source-link"
                              title={src.url}
                            >
                              <span className="msg-source-index">{idx + 1}</span>
                              <span className="msg-source-title">{src.title}</span>
                              <span className="msg-source-host">{src.host}</span>
                            </a>
                          ))}
                        </div>
                      )
                    })()
                  : null}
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
              {tool.autoApproved ? (
                <Tag
                  tone="neutral"
                  title={`Auto-approved (${tool.autoApproved.approvalMode}, ${tool.autoApproved.sandboxMode} sandbox)`}
                >
                  Auto-approved
                </Tag>
              ) : null}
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
                {permission.allowForChatEligible && !conversation.ephemeral ? (
                  <Button
                    variant="tonal"
                    size="sm"
                    onClick={() =>
                      void handlePermission(ALLOW_FOR_CHAT_OPTION_ID, { allowForChat: true })
                    }
                  >
                    Allow for this chat
                  </Button>
                ) : null}
              </div>
            )}
          </div>
        ) : null}

        {computerApproval ? (() => {
          const isChromeApproval = computerApproval.tool.startsWith('chrome_')
          return (
          <div className="permission computer-approval">
            <h3>
              {isChromeApproval
                ? `Let the agent act in ${computerApproval.deviceName}?`
                : `Let the agent use the desktop on ${computerApproval.deviceName}?`}
            </h3>
            {computerApproval.firstAction ? (
              <ComputerFirstAction action={computerApproval.firstAction} />
            ) : (
              <p>
                {isChromeApproval
                  ? 'The run is waiting for its owner to allow Chrome actions on approved tabs. What the agent would click or fill is hidden from shared conversations.'
                  : `The run is waiting for its owner to allow desktop actions, starting with ${computerToolKind(computerApproval.tool)}. What the agent would do on their screen isn't part of a shared conversation.`}
              </p>
            )}
            <p className="muted small">
              {isChromeApproval
                ? 'Allowing covers clicking, filling non-password fields, and scrolling on tabs you approved in the Overseeker Chrome extension for the rest of this run. Switching My Chrome off below stops it immediately. Denying keeps tab reading and screenshots working. If nobody answers by '
                : "Allowing covers clicking, typing, key presses and scrolling for the rest of this run, without asking again. It doesn't carry to the next run, and switching Computer use off above stops it immediately. Denying means no desktop actions for the rest of this run, while looking at the screen keeps working. If nobody answers by "}
              {new Date(computerApproval.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })},
              the hub treats the silence as no.
            </p>
            {conversation.sharedWithMe ? (
              <p className="muted small">
                {isChromeApproval
                  ? 'Only the conversation owner can answer this.'
                  : "Only the device's owner can answer this."}
              </p>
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
          )
        })() : null}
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
              <div className="msg-content msg-markdown">
                <MarkdownView
                  source={streamText}
                  artifacts={artifacts}
                  activeArtifactId={
                    workspaceOpen && workspaceTab === 'artifacts' ? selectedArtifactId : null
                  }
                  onOpenArtifact={handleOpenArtifact}
                  onDownloadArtifact={downloadArtifactFile}
                  collapseArtifacts
                  streaming={true}
                  messageId="streaming"
                />
              </div>
              {(() => {
                const liveSources = extractWebSearchCitations(tools)
                if (liveSources.length === 0) return null
                return (
                  <div className="msg-sources" aria-label="Sources">
                    <span className="msg-sources-label">Sources</span>
                    {liveSources.map((src, idx) => (
                      <a
                        key={src.url}
                        href={src.url}
                        target="_blank"
                        rel="noreferrer noopener"
                        className="msg-source-link"
                        title={src.url}
                      >
                        <span className="msg-source-index">{idx + 1}</span>
                        <span className="msg-source-title">{src.title}</span>
                        <span className="msg-source-host">{src.host}</span>
                      </a>
                    ))}
                  </div>
                )
              })()}
            </div>
          </article>
        ) : null}

        {usage ? <div className="usage-inline">{usageLine(usage)}</div> : null}

        {error ? <div className="error">{error}</div> : null}

        <div ref={bottomRef} />
        </div>
      </div>
      {!followingOutput && (running || permission || computerApproval) ? (
        <div className="chat-jump">
          <Button
            variant={permission || computerApproval ? 'primary' : 'secondary'}
            size="sm"
            onClick={() => {
              setFollowOutput(true)
              bottomRef.current?.scrollIntoView({ block: 'end' })
            }}
          >
            {permission || computerApproval ? 'Approval needed below' : 'Jump to latest'}
          </Button>
        </div>
      ) : null}

      {conversation.sharedWithMe ? (
        <div className="composer-shell">
        <div className="composer composer-card fork-bar">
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
                {runnableForkDevices.map((candidate) => (
                  <option key={candidate.id} value={candidate.id}>
                    {candidate.name}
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
        </div>
      ) : (
      <div className="composer-shell">
      {droppedFolderPath ? (
        <Banner
          tone="accent"
          role="status"
          className="chat-folder-drop-banner"
          action={
            <ButtonGroup>
              {canBindWorkspaceSandbox ? (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={folderDropBusy || running}
                  onClick={() => void handleConfirmDroppedFolder(true)}
                >
                  {folderDropBusy ? 'Binding…' : 'Bind folder + Workspace sandbox'}
                </Button>
              ) : null}
              {canBindWorkingFolder ? (
                <Button
                  variant={canBindWorkspaceSandbox ? 'secondary' : 'primary'}
                  size="sm"
                  disabled={folderDropBusy || running}
                  onClick={() => void handleConfirmDroppedFolder(false)}
                >
                  Working folder only
                </Button>
              ) : null}
              <Button
                variant="ghost"
                size="sm"
                disabled={folderDropBusy}
                onClick={() => {
                  setFolderDropError('')
                  onDroppedFolderConsumed?.()
                }}
              >
                Dismiss
              </Button>
            </ButtonGroup>
          }
        >
          <strong>Bind dropped folder?</strong>{' '}
          <code className="chat-folder-drop-path">{droppedFolderPath}</code>
          {!canBindWorkingFolder ? (
            <span> — Cannot bind a working folder on this conversation.</span>
          ) : !canBindWorkspaceSandbox ? (
            <span>
              {' '}
              {device?.kind !== 'open-terminal'
                ? '— Working folder only (workspace sandboxing requires a paired open-terminal device).'
                : '— Working folder only (only the device owner can change workspace sandbox mode).'}
            </span>
          ) : null}
          {folderDropError ? <div className="error small">{folderDropError}</div> : null}
        </Banner>
      ) : null}
      <form
        className={dragOver ? 'composer composer-card drag-over' : 'composer composer-card'}
        onSubmit={handleSend}
        onDragOver={handleComposerDragOver}
        onDragLeave={handleComposerDragLeave}
        onDrop={handleComposerDrop}
      >
        {pendingAttachments.length > 0 || cwd.trim() || activeProjectName || computerUse || browserBridge ? (
          <div className="composer-chips" aria-label="Active prompt context">
            {browserBridge ? (
              <span className="pending-attachment">
                My Chrome
                {browserBridgeStatus?.online
                  ? ` · ${browserBridgeStatus.approvedTabs.length} ${browserBridgeStatus.approvedTabs.length === 1 ? 'tab' : 'tabs'}`
                  : ' · offline'}
                <button
                  type="button"
                  className="ghost small"
                  aria-label="Turn off My Chrome"
                  disabled={browserBridgeBusy}
                  onClick={() => void handleBrowserBridgeChange(false)}
                >
                  ×
                </button>
              </span>
            ) : null}
            {cwd.trim() ? (
              <button
                type="button"
                className="pending-attachment composer-chip-link"
                title={`Working folder: ${cwd}`}
                disabled={cwdBusy || running || conversation.ephemeral}
                onClick={() => setFolderPickerOpen(true)}
              >
                Folder: {shortChatPath(cwd)}
              </button>
            ) : null}
            {activeProjectName ? (
              <button
                type="button"
                className="pending-attachment composer-chip-link"
                title="Change conversation project"
                disabled={projectBusy || running}
                onClick={() => setProjectDialogOpen(true)}
              >
                Project: {activeProjectName}
              </button>
            ) : null}
            {computerUse && desktopAvailable ? (
              <button
                type="button"
                className="pending-attachment composer-chip-link"
                title="Open Desktop in the Workspace panel"
                onClick={() => openWorkspaceTab('desktop')}
              >
                Computer use · View Desktop
              </button>
            ) : null}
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

        {memoryNotice ? (
          <Banner
            tone="ok"
            action={
              <button type="button" className="ghost small" onClick={() => setMemoryNotice('')}>
                Dismiss
              </button>
            }
          >
            {memoryNotice}
          </Banner>
        ) : null}
        {pendingMemories.length > 0 ? (
          <Banner
            tone="accent"
            action={
              <div className="settings-inline-row">
                <button
                  type="button"
                  className="primary small"
                  disabled={memoryActionBusyId === pendingMemories[0]!.id}
                  onClick={() => void handleApprovePendingMemory(pendingMemories[0]!)}
                >
                  Approve
                </button>
                <button
                  type="button"
                  className="ghost small"
                  disabled={memoryActionBusyId === pendingMemories[0]!.id}
                  onClick={() => void handleDismissPendingMemory(pendingMemories[0]!)}
                >
                  Dismiss
                </button>
              </div>
            }
          >
            <strong>
              Memory suggested
              {pendingMemories.length > 1 ? ` (1 of ${pendingMemories.length})` : ''}:
            </strong>{' '}
            {pendingMemories[0]!.content}
          </Banner>
        ) : null}
        {attachError ? <div className="error">{attachError}</div> : null}
        {busyNotice ? (
          <p className="muted small" role="status">
            The agent is still working. Your message stays here until you send it after this run
            finishes, or stop the run first.
          </p>
        ) : null}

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
          <ul className="slash-menu" role="listbox" aria-label="Slash commands, prompts, skills, and plugins">
            {slashMatches.map((item, index) => (
              <li key={item.key}>
                <button
                  type="button"
                  role="option"
                  aria-selected={index === Math.min(slashIndex, slashMatches.length - 1)}
                  className={index === Math.min(slashIndex, slashMatches.length - 1) ? 'slash-item active' : 'slash-item'}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => selectSlashItem(item)}
                >
                  <span className="slash-name">/{item.trigger}</span>
                  {item.description ? <span className="muted small">{item.description}</span> : null}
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
                  className={index === Math.min(atIndex, atMatches.length - 1) ? 'slash-item active' : 'slash-item'}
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
          ref={composerRef}
          className="composer-textarea"
          aria-label="Message"
          placeholder={
            conversation.archivedAt
              ? 'Restore this conversation to send new messages'
              : planMode
                ? 'Plan with the agent… (plan mode: no file edits or terminal commands)'
                : 'Message Overseeker… (Enter sends, Shift+Enter adds a line)'
          }
          disabled={Boolean(conversation.archivedAt)}
          value={input}
          rows={2}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={handleKeyDown}
          onPaste={handleComposerPaste}
        />

        <VoiceModeControls
          hideToggle
          enabled={voiceModeEnabled}
          onEnabledChange={setVoiceModeEnabled}
          disabled={Boolean(conversation.archivedAt)}
          conversationId={conversation.id}
          isResponding={running}
          latestAssistantMessage={latestAssistantMessage}
          serverTtsAvailable={voiceCaps.serverTtsAvailable}
          defaultVoice={voiceCaps.defaultVoice}
          onSpeakText={synthesizeSpeech}
          onTranscript={handleVoiceTranscript}
          onError={(msg) => setAttachError(msg)}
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
                  title="Attach file, screenshot, working folder, saved assistant, or MCPs"
                  disabled={running || attaching || Boolean(conversation.archivedAt)}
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
                disabled={running || attaching || Boolean(conversation.ephemeral)}
                onSelect={() => fileInputRef.current?.click()}
              >
                {attaching ? 'Attaching…' : 'Attach file…'}
              </DropdownMenuItem>
              {!conversation.ephemeral ? (
                <DropdownMenuItem
                  disabled={running || attaching || Boolean(conversation.archivedAt)}
                  onSelect={() => void handleCaptureScreen()}
                >
                  Capture screenshot
                </DropdownMenuItem>
              ) : null}
              {canPickFolder && device && !conversation.ephemeral ? (
                <DropdownMenuItem
                  disabled={cwdBusy || running}
                  onSelect={() => setFolderPickerOpen(true)}
                >
                  Working folder…
                </DropdownMenuItem>
              ) : null}
              {!conversation.ephemeral ? (
                <DropdownMenuItem
                  disabled={running || Boolean(conversation.archivedAt)}
                  onSelect={() => void handleAssistantPickerOpenChange(true)}
                >
                  Use saved assistant…
                </DropdownMenuItem>
              ) : null}
              {!conversation.ephemeral && hasMcpOrConnectors ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    disabled={running || mcpBusy}
                    onSelect={() => setMcpPickerOpen(true)}
                  >
                    MCP &amp; connectors ({planMode ? 'off in plan' : `${activeToolsCount}/${totalToolsCount}`})
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenu>

            <Popover
              open={devicePopoverOpen}
              onOpenChange={setDevicePopoverOpen}
              side="top"
              align="start"
              ariaLabel="Conversation computer"
              className="composer-popover"
              trigger={
                <button
                  type="button"
                  className="composer-chip-btn"
                  aria-label={`Computer: ${device?.name ?? 'Unknown device'}`}
                  title="Active computer for this conversation (click to start or fork on another computer)"
                >
                  <span className={`dot ${device?.status ?? 'unknown'}`} aria-hidden="true" />
                  <span className="composer-chip-label">{device?.name ?? 'Unknown device'}</span>
                  <span className="composer-caret" aria-hidden="true">▾</span>
                </button>
              }
            >
              <div className="composer-popover-body">
                <div className="composer-popover-title">Active computer</div>
                <p className="muted small composer-popover-note">
                  This conversation runs on <strong>{device?.name ?? 'Unknown device'}</strong>.
                  Start a new chat on another computer below:
                </p>
                {runnableForkDevices.length > 0 ? (
                  <ul className="composer-popover-list">
                    {runnableForkDevices.map((candidate) => {
                      const isCurrent = candidate.id === conversation.deviceId
                      return (
                        <li key={candidate.id}>
                          <button
                            type="button"
                            className={
                              isCurrent
                                ? 'composer-popover-item selected'
                                : 'composer-popover-item'
                            }
                            onClick={() => {
                              setDevicePopoverOpen(false)
                              if (!isCurrent) onStartNewChatOnDevice?.(candidate.id)
                            }}
                          >
                            <span className={`dot ${candidate.status}`} aria-hidden="true" />
                            <span className="composer-popover-item-name">{candidate.name}</span>
                            <span className="muted small">
                              {isCurrent ? 'Current' : 'New chat'}
                            </span>
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                ) : null}
                {onOpenDevices ? (
                  <div className="composer-popover-foot">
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
                ) : null}
              </div>
            </Popover>

            {conversation.harness === 'opencode' ? (
              <select
                className="composer-select"
                aria-label="Model for this conversation"
                title={
                  chosenModel
                    ? modelFactsLine(chosenModel) || `Model: ${chosenModel.name}`
                    : 'Model for the next run'
                }
                value={model ?? ''}
                disabled={modelBusy || running || modelsLoading || Boolean(conversation.archivedAt)}
                onChange={(event) => void handleModelChange(event.target.value)}
              >
                <option value="">
                  {modelsLoading
                    ? 'Loading models…'
                    : `Default${providers?.defaultModel ? ` (${shortChatModel(providers.defaultModel)})` : ''}`}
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
            ) : null}
          </div>

          <div className="composer-bar-right">
            <ComposerControls
              disabled={Boolean(conversation.archivedAt)}
              running={running}
              webSearchAvailable={webSearchConfigured}
              webSearchEnabled={webSearchConfigured && !planMode}
              onToggleWebSearch={webSearchConfigured ? undefined : () => {}}
              deepResearchAvailable={Boolean(onOpenResearch) && !conversation.ephemeral}
              onOpenDeepResearch={onOpenResearch}
              computerUseAvailable={
                conversation.harness === 'opencode' && device?.kind === 'open-terminal'
              }
              computerUseEnabled={computerUse}
              computerUseBusy={computerUseBusy}
              onToggleComputerUse={(enabled) =>
                handleSelectMode(enabled ? 'computer_use' : 'standard')
              }
              browserBridgeAvailable={
                conversation.harness === 'opencode' &&
                !conversation.ephemeral &&
                Boolean(browserBridgeStatus?.paired || browserBridge)
              }
              browserBridgeEnabled={browserBridge}
              browserBridgeOnline={Boolean(browserBridgeStatus?.online)}
              browserBridgeBusy={browserBridgeBusy}
              onToggleBrowserBridge={handleBrowserBridgeChange}
              connectors={!conversation.ephemeral ? composerConnectors : undefined}
              connectorsBusy={mcpBusy}
              connectorsDisabledNote={
                planMode
                  ? 'Plan mode is on — org MCP servers and write connectors are paused.'
                  : undefined
              }
              onToggleConnector={(id) => handleToggleComposerConnector(id)}
              onOpenConnectorsDialog={
                !conversation.ephemeral && hasMcpOrConnectors
                  ? () => setMcpPickerOpen(true)
                  : undefined
              }
              workingFolder={canPickFolder ? cwd : undefined}
              canPickWorkingFolder={canPickFolder && Boolean(device) && !conversation.ephemeral}
              workingFolderBusy={cwdBusy}
              onPickWorkingFolder={() => setFolderPickerOpen(true)}
              effort={effort}
              onEffortChange={setEffort}
              responseStyle={responseStyle}
              onResponseStyleChange={setResponseStyle}
            />

            {conversation.harness === 'opencode' ? (
              <DropdownMenu
                side="top"
                align="end"
                ariaLabel="Run mode"
                trigger={
                  <button
                    type="button"
                    className={
                      activeMode !== 'standard'
                        ? 'composer-chip-btn active'
                        : 'composer-chip-btn'
                    }
                    aria-label={`Mode: ${activeModeLabel}`}
                    title="Choose agent execution mode"
                    disabled={planBusy || computerUseBusy || Boolean(conversation.archivedAt) || (running && !computerUse)}
                  >
                    <span className="composer-chip-label">{activeModeLabel}</span>
                    <span className="composer-caret" aria-hidden="true">▾</span>
                  </button>
                }
              >
                <DropdownMenuItem
                  disabled={running && !computerUse}
                  onSelect={() => void handleSelectMode('standard')}
                >
                  {activeMode === 'standard' ? '✓ ' : ''}Standard — full coding &amp; tools
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={running}
                  onSelect={() => void handleSelectMode('plan')}
                >
                  {activeMode === 'plan' ? '✓ ' : ''}Plan — read-only planning
                </DropdownMenuItem>
                {device?.kind === 'open-terminal' ? (
                  <DropdownMenuItem
                    disabled={running && !computerUse}
                    onSelect={() => void handleSelectMode('computer_use')}
                  >
                    {activeMode === 'computer_use' ? '✓ ' : ''}Computer use — desktop GUI
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenu>
            ) : null}

            <VoiceModeToggleButton
              enabled={voiceModeEnabled}
              available={voiceModeAvailable}
              disabled={Boolean(conversation.archivedAt)}
              phase={running ? 'thinking' : 'idle'}
              onToggle={() => setVoiceModeEnabled((v) => !v)}
            />

            <DictationButton
              compact
              disabled={Boolean(conversation.archivedAt) || running}
              onTranscript={(spoken) =>
                setInput((prev) => (prev.trim() ? `${prev.replace(/\s+$/, '')} ${spoken}` : spoken))
              }
              onError={(msg) => setAttachError(msg)}
            />

            {running ? (
              <button
                type="button"
                className="composer-send-btn danger"
                aria-label="Stop"
                title="Stop current run"
                onClick={() => void handleStop()}
              >
                <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true">
                  <rect x="6" y="6" width="12" height="12" />
                </svg>
              </button>
            ) : (
              <button
                type="submit"
                className="composer-send-btn primary"
                aria-label="Send"
                title="Send message"
                disabled={
                  Boolean(conversation.archivedAt) ||
                  (!input.trim() && pendingAttachments.length === 0)
                }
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
            )}
          </div>
        </div>

        {(() => {
          const deviceSandboxMode: DeviceSandboxMode = device?.sandbox?.mode ?? 'none'
          const deviceIsSandboxed =
            deviceSandboxMode === 'workspace' || deviceSandboxMode === 'read-only'
          const deviceSandboxLabel =
            deviceSandboxMode === 'workspace'
              ? 'Sandboxed: Workspace'
              : deviceSandboxMode === 'read-only'
                ? 'Sandboxed: Read-only'
                : 'No Sandbox'
          const deviceSandboxTitle =
            deviceSandboxMode === 'workspace'
              ? 'Isolated to one workspace folder (Container or OS sandbox).'
              : deviceSandboxMode === 'read-only'
                ? 'Inspect workspace files without write or network access.'
                : 'Direct host access; required for local SolidWorks / Autodesk COM.'
          const requireSandboxedDevices = orgGovernance?.requireSandboxedDevices === true
          const allowAutoApproveUnsandboxed = orgGovernance?.allowAutoApproveUnsandboxed !== false
          const overrideNotes: string[] = []
          if (device && requireSandboxedDevices && !deviceIsSandboxed) {
            overrideNotes.push(
              'Workspace policy requires sandboxed devices — prompts on this No Sandbox device are blocked until it is sandboxed.',
            )
          }
          if (planMode) {
            overrideNotes.push('Plan mode overrides approvals (writes blocked).')
          } else if (deviceSandboxMode === 'read-only' && approvalMode !== 'ask') {
            overrideNotes.push('Read-only sandbox blocks write tools.')
          } else if (approvalMode === 'auto_sandbox' && !deviceIsSandboxed) {
            overrideNotes.push('Auto (sandbox) falls back to Ask on a No Sandbox device.')
          } else if (
            approvalMode === 'auto_all' &&
            !deviceIsSandboxed &&
            !allowAutoApproveUnsandboxed
          ) {
            overrideNotes.push(
              'Workspace policy disables Auto (all) on No Sandbox devices — approvals fall back to Ask.',
            )
          }
          const approvalOverrideNote = overrideNotes.join(' ')
          return (
            <div
              className="composer-policy-strip"
              aria-label="Device sandbox and tool approval policy"
            >
              {device ? (
                <Tag tone={deviceIsSandboxed ? 'ok' : 'warn'} title={deviceSandboxTitle}>
                  {deviceSandboxLabel}
                </Tag>
              ) : null}
              {!conversation.ephemeral && !conversation.sharedWithMe ? (
                <label className="composer-approval-group">
                  <span className="muted small">Approvals</span>
                  <Select
                    className="composer-approval-select"
                    aria-label="Tool approval mode"
                    value={approvalMode}
                    disabled={approvalModeBusy || running || Boolean(conversation.archivedAt)}
                    onChange={(event) =>
                      void handleApprovalModeChange(event.target.value as ConversationApprovalMode)
                    }
                  >
                    <option value="ask">Ask</option>
                    <option value="auto_sandbox">Auto (sandbox)</option>
                    <option value="auto_all">Auto (all)</option>
                  </Select>
                </label>
              ) : null}
              {approvalOverrideNote ? (
                <span className="muted small composer-policy-note" role="status">
                  {approvalOverrideNote}
                </span>
              ) : null}
            </div>
          )
        })()}
      </form>
      </div>
      )}
      </div>

      {workspaceOpen && !workspaceExpanded ? (
        <ResizeHandle
          label="Resize workspace panel"
          handleProps={sidePane.handleProps}
        />
      ) : null}

      {workspaceOpen ? (
        <aside
          className="workspace-sidepanel"
          aria-label="Workspace panel"
        >
          <div className="workspace-sidepanel-head">
            <div className="workspace-sidepanel-tabs" role="tablist" aria-label="Workspace tools">
              <button
                type="button"
                role="tab"
                aria-selected={workspaceTab === 'overview'}
                className={workspaceTab === 'overview' ? 'workspace-tab active' : 'workspace-tab'}
                onClick={() => setWorkspaceTab('overview')}
              >
                Overview
              </button>
              {terminalAvailable && device ? (
                <button
                  type="button"
                  role="tab"
                  aria-selected={workspaceTab === 'terminal'}
                  className={workspaceTab === 'terminal' ? 'workspace-tab active' : 'workspace-tab'}
                  onClick={() => setWorkspaceTab('terminal')}
                >
                  Terminal
                </button>
              ) : null}
              {canShowFilesTab ? (
                <button
                  type="button"
                  role="tab"
                  aria-selected={workspaceTab === 'files'}
                  className={workspaceTab === 'files' ? 'workspace-tab active' : 'workspace-tab'}
                  onClick={() => setWorkspaceTab('files')}
                >
                  Files
                </button>
              ) : null}
              {canShowDiffTab ? (
                <button
                  type="button"
                  role="tab"
                  aria-selected={workspaceTab === 'diff'}
                  className={workspaceTab === 'diff' ? 'workspace-tab active' : 'workspace-tab'}
                  onClick={() => setWorkspaceTab('diff')}
                >
                  Diff
                </button>
              ) : null}
              {browserAvailable && device ? (
                <button
                  type="button"
                  role="tab"
                  aria-selected={workspaceTab === 'browser'}
                  className={workspaceTab === 'browser' ? 'workspace-tab active' : 'workspace-tab'}
                  onClick={() => setWorkspaceTab('browser')}
                >
                  Browser
                </button>
              ) : null}
              {desktopAvailable && device ? (
                <button
                  type="button"
                  role="tab"
                  aria-selected={workspaceTab === 'desktop'}
                  className={workspaceTab === 'desktop' ? 'workspace-tab active' : 'workspace-tab'}
                  onClick={() => setWorkspaceTab('desktop')}
                >
                  Desktop
                </button>
              ) : null}
              <button
                type="button"
                role="tab"
                aria-selected={workspaceTab === 'artifacts'}
                className={workspaceTab === 'artifacts' ? 'workspace-tab active' : 'workspace-tab'}
                onClick={() => setWorkspaceTab('artifacts')}
              >
                Artifacts{totalArtifactsCount > 0 ? ` (${totalArtifactsCount})` : ''}
              </button>
            </div>
            <div className="workspace-sidepanel-controls">
              <Tooltip
                content={workspaceExpanded ? 'Restore split view' : 'Expand workspace panel'}
                side="bottom"
              >
                <button
                  type="button"
                  className="chat-topbar-btn"
                  aria-label={workspaceExpanded ? 'Restore split view' : 'Expand workspace panel'}
                  onClick={() => setWorkspaceExpanded((v) => !v)}
                >
                  {workspaceExpanded ? '⇥' : '⇤'}
                </button>
              </Tooltip>
              <button
                type="button"
                className="chat-topbar-btn"
                aria-label="Close workspace panel"
                title="Close workspace panel"
                onClick={handleCloseWorkspacePanel}
              >
                ×
              </button>
            </div>
          </div>

          <div className="workspace-sidepanel-body">
            {workspaceTab === 'overview' ? (
              <div className="workspace-overview">
                {conversation.harness === 'opencode' ? (
                  <div className="workspace-overview-card">
                    <div className="workspace-overview-row">
                      <strong className="small">Run context</strong>
                      <Button variant="ghost" size="sm" onClick={() => setInspectorOpen(true)}>
                        Inspect context
                      </Button>
                    </div>
                    <div className="context-meter">
                      {meter.percent !== null ? (
                        <span className="context-track" aria-hidden="true">
                          <span
                            className="context-fill"
                            style={{ width: `${Math.min(100, Math.max(0, meter.percent))}%` }}
                          />
                        </span>
                      ) : null}
                      <span className="muted small">{meter.text}</span>
                    </div>
                    {chosenModel ? (
                      <p className="muted small workspace-overview-note">
                        {modelFactsLine(chosenModel) || "The server didn't report facts for this model"}
                      </p>
                    ) : null}
                  </div>
                ) : null}

                {canPickFolder ? (
                  <div className="workspace-overview-card">
                    <strong className="small">Working folder</strong>
                    <div className="workspace-overview-inline">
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
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={cwdBusy || running}
                          onClick={() => setFolderPickerOpen(true)}
                        >
                          Browse…
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {!conversation.ephemeral && !conversation.sharedWithMe ? (
                  <div className="workspace-overview-card">
                    <label className="field">
                      <span>Project</span>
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
                  </div>
                ) : null}

                {!conversation.ephemeral && hasMcpOrConnectors ? (
                  <div className="workspace-overview-card">
                    <div className="workspace-overview-row">
                      <strong className="small">MCP &amp; connectors</strong>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={running || mcpBusy}
                        onClick={() => setMcpPickerOpen(true)}
                      >
                        Configure ({planMode ? 'off' : `${activeToolsCount}/${totalToolsCount}`})
                      </Button>
                    </div>
                  </div>
                ) : null}

                {orgSkillItems.length > 0 && skillSettings ? (
                  <div className="workspace-overview-card">
                    <div className="workspace-overview-row">
                      <strong className="small">Org skills</strong>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={running || skillsBusy}
                        onClick={() => setSkillsPickerOpen(true)}
                      >
                        Configure (
                        {skillSettings.enabled
                          ? `${orgSkillItems.filter((s) => !skillSettings.disabledSlugs.includes(s.slug)).length}/${orgSkillItems.length}`
                          : 'off'}
                        )
                      </Button>
                    </div>
                  </div>
                ) : null}

                <div className="workspace-overview-card">
                  <div className="workspace-overview-row">
                    <strong className="small">Artifacts ({totalArtifactsCount})</strong>
                    {totalArtifactsCount > 0 ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setWorkspaceTab('artifacts')}
                      >
                        Preview all
                      </Button>
                    ) : null}
                  </div>
                  {totalArtifactsCount === 0 ? (
                    <p className="muted small workspace-overview-note">
                      Documents, code blocks, SVG, HTML, or 3D models generated in this chat appear here.
                    </p>
                  ) : (
                    <ul className="workspace-artifact-list">
                      {stored3dItems.map((item) => (
                        <li key={`stored3d:${item.id}`}>
                          <button
                            type="button"
                            className="workspace-artifact-item"
                            onClick={() => {
                              userClosedArtifactsRef.current = false
                              setSelectedArtifactId(`stored3d:${item.id}`)
                              setWorkspaceTab('artifacts')
                            }}
                          >
                            <span className="workspace-artifact-title">{item.title}</span>
                            <Tag tone="accent">model3d</Tag>
                          </button>
                        </li>
                      ))}
                      {artifacts.map((artifact) => (
                        <li key={artifact.id}>
                          <button
                            type="button"
                            className="workspace-artifact-item"
                            onClick={() => handleOpenArtifact(artifact)}
                          >
                            <span className="workspace-artifact-title">{artifact.title}</span>
                            <Tag tone="neutral">{artifact.kind}</Tag>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            ) : workspaceTab === 'terminal' && device && terminalAvailable ? (
              <TerminalPanel device={device} onClose={() => setWorkspaceOpen(false)} />
            ) : workspaceTab === 'files' && device && canShowFilesTab ? (
              workspaceExpanded ? (
                <FilesPanel device={device} onClose={() => setWorkspaceOpen(false)} />
              ) : (
                <ConversationFiles
                  device={device}
                  rootPath={conversation.cwd}
                  refreshKey={filesRefreshKey}
                  onClose={() => setWorkspaceOpen(false)}
                />
              )
            ) : workspaceTab === 'diff' && device && canShowDiffTab ? (
              <GitDiffPane
                device={device}
                rootPath={conversation.cwd}
                refreshKey={filesRefreshKey}
                onClose={() => setWorkspaceOpen(false)}
              />
            ) : workspaceTab === 'browser' && device && browserAvailable ? (
              <BrowserPanel
                key={`browser-${device.id}`}
                device={device}
                onClose={() => setWorkspaceOpen(false)}
              />
            ) : workspaceTab === 'desktop' && device && desktopAvailable ? (
              <DesktopPanel
                key={`desktop-${device.id}`}
                device={device}
                onClose={() => setWorkspaceOpen(false)}
              />
            ) : (
              <ArtifactsPanel
                artifacts={artifacts}
                selectedArtifactId={selectedArtifactId}
                onSelectArtifact={setSelectedArtifactId}
                conversationId={conversation.ephemeral ? undefined : conversation.id}
                currentUserId={currentUserId}
                device={device}
                rootPath={conversation.cwd}
                refreshKey={filesRefreshKey + stored3dRefreshKey}
                stored3dItems={stored3dItems}
                onStored3dUpdated={(updated: RichArtifact) => {
                  setStored3dItems((prev) =>
                    prev.map((item) =>
                      item.id === updated.id
                        ? {
                            ...item,
                            title: updated.title,
                            currentVersion: updated.currentVersion,
                            updatedAt: updated.updatedAt,
                          }
                        : item,
                    ),
                  )
                }}
                onClose={handleCloseWorkspacePanel}
              />
            )}
          </div>
        </aside>
      ) : null}
      </div>

      <Dialog
        open={rememberDialogOpen}
        onOpenChange={(open) => {
          setRememberDialogOpen(open)
          if (!open) setRememberError('')
        }}
        title="Save to cross-chat memory"
        description="Remember a concise preference or fact across future conversations. Only you can view or edit your memories."
        ariaLabel="Save to cross-chat memory"
        size="sm"
        footer={
          <>
            <Button
              variant="ghost"
              disabled={rememberSaving}
              onClick={() => setRememberDialogOpen(false)}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={rememberSaving || !rememberDraft.trim()}
              onClick={() => void handleSaveRememberDialog()}
            >
              {rememberSaving ? 'Saving…' : 'Save memory'}
            </Button>
          </>
        }
      >
        <div className="settings-stack-sm">
          <textarea
            rows={3}
            aria-label="Memory content"
            maxLength={MAX_MEMORY_CONTENT_LENGTH}
            value={rememberDraft}
            disabled={rememberSaving}
            onChange={(event) => {
              setRememberDraft(event.target.value)
              setRememberError('')
            }}
          />
          <select
            aria-label="Memory category"
            value={rememberCategory}
            disabled={rememberSaving}
            onChange={(event) => setRememberCategory(event.target.value as MemoryCategory)}
          >
            {MEMORY_CATEGORIES.map((cat) => (
              <option key={cat} value={cat}>
                {cat === 'preference' ? 'Preference' : cat === 'context' ? 'Context' : 'Fact'}
              </option>
            ))}
          </select>
          {rememberError ? <Banner tone="danger">{rememberError}</Banner> : null}
        </div>
      </Dialog>

      <Dialog
        open={assistantPickerOpen}
        onOpenChange={(next) => void handleAssistantPickerOpenChange(next)}
        title="Saved assistants"
        description="Picking an assistant inserts its instructions into the draft composer."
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
            <Button variant="secondary" onClick={() => setAssistantPickerOpen(false)}>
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
                  {creatingAssistant ? 'Saving…' : 'Save'}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={creatingAssistant}
                  onClick={() => void handleCreateAssistant(true)}
                >
                  {creatingAssistant ? 'Saving…' : 'Save & use'}
                </Button>
              </div>
            </div>
          ) : null}
          {assistantsLoading ? (
            <div className="muted small assistant-popover-status">Loading assistants…</div>
          ) : assistantsError ? (
            <div className="error small assistant-popover-status">{assistantsError}</div>
          ) : assistants.length === 0 ? (
            <div className="muted small assistant-popover-status">
              No saved assistants yet. Click + New assistant to create one.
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
                      <Tag tone="accent" title="Shared with everyone in this workspace">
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
      </Dialog>

      <Dialog
        open={projectDialogOpen}
        onOpenChange={setProjectDialogOpen}
        title="Conversation project"
        description="The project's instructions and files apply starting from the next run."
        ariaLabel="Assign project"
        size="sm"
        footer={
          <Button variant="primary" onClick={() => setProjectDialogOpen(false)}>
            Done
          </Button>
        }
      >
        <div className="field">
          <label htmlFor="chat-project-dialog-select">Project</label>
          <select
            id="chat-project-dialog-select"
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
        </div>
      </Dialog>

      <Dialog
        open={renameDialogOpen && !conversation.ephemeral && !conversation.sharedWithMe}
        onOpenChange={(open) => {
          if (!open && !renameBusy) setRenameDialogOpen(false)
        }}
        title="Rename conversation"
        ariaLabel="Rename conversation"
        size="sm"
        footer={
          <>
            <Button
              variant="ghost"
              disabled={renameBusy}
              onClick={() => setRenameDialogOpen(false)}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={renameBusy || !renameDraft.trim()}
              onClick={() => void handleSaveRename()}
            >
              {renameBusy ? 'Saving…' : 'Save'}
            </Button>
          </>
        }
      >
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void handleSaveRename()
          }}
        >
          <div className="field">
            <label htmlFor="chat-rename-input">Title</label>
            <input
              id="chat-rename-input"
              type="text"
              maxLength={200}
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              autoFocus
            />
          </div>
        </form>
      </Dialog>

      <Dialog
        open={mcpPickerOpen && !conversation.ephemeral && hasMcpOrConnectors}
        onOpenChange={setMcpPickerOpen}
        title="Active MCP servers & connectors"
        description="Opt in to org-approved MCP servers (run on your device) and connected hub connectors (tokens sealed on the hub) for this conversation."
        ariaLabel="MCP servers and connectors"
        size="md"
        footer={
          <Button variant="primary" onClick={() => setMcpPickerOpen(false)}>
            Done
          </Button>
        }
      >
        <div className="stack">
          {planMode ? (
            <Banner tone="warn" role="status">
              Plan mode is on, so the hub attaches no org MCP servers and blocks non-read connector tools.
            </Banner>
          ) : mcpRemoteDevice && visibleMcps.length > 0 ? (
            <Banner tone="accent" role="status">
              Device MCP servers run directly on {device?.name ?? 'your device'} (configured in
              Settings → Skills &amp; plugins). Hub connectors below stay proxied through the hub.
            </Banner>
          ) : null}
          {visibleMcps.length + deletedMcps.length > 0 ? (
            <strong className="small">Org MCP servers (device-local)</strong>
          ) : null}
          {visibleMcps.map((srv) => {
            const active = (enabledMcps ?? []).includes(srv.name)
            const target = srv.type === 'local' ? (srv.command ?? []).join(' ') : (srv.url ?? '')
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
                    {target ? ` · ${target.length > 44 ? `${target.slice(0, 44)}…` : target}` : ''})
                  </span>
                  {unavailable ? (
                    <Tag tone="warn" className="chat-inline-tag">
                      unavailable — {unavailable}
                    </Tag>
                  ) : null}
                </span>
              </label>
            )
          })}
          {deletedMcps.map((name) => (
            <label key={name} className="plan-toggle">
              <input
                type="checkbox"
                checked
                disabled={mcpBusy || running || conversation.harness !== 'opencode'}
                onChange={() => void handleToggleMcpServer(name)}
              />
              <span>
                {name}
                <Tag tone="warn" className="chat-inline-tag">
                  definition deleted; switch off to run
                </Tag>
              </span>
            </label>
          ))}
          {connectedHubConnectors.length > 0 ? (
            <>
              <strong className="small">Hub connectors (Activepieces &amp; OAuth)</strong>
              <p className="muted small chat-dialog-copy">
                Tokens stay sealed on the hub; write/send actions ask approval in chat.
              </p>
              {connectedHubConnectors.map((conn) => {
                const active = enabledConnectors.includes(conn.key)
                return (
                  <label key={conn.key} className="plan-toggle">
                    <input
                      type="checkbox"
                      checked={active}
                      disabled={mcpBusy || running}
                      onChange={() => void handleToggleConnector(conn.key)}
                    />
                    <span>
                      {conn.name}{' '}
                      <span className="muted small">(@{conn.slug} · {conn.description})</span>
                    </span>
                  </label>
                )
              })}
            </>
          ) : null}
        </div>
      </Dialog>

      <Dialog
        open={skillsPickerOpen && orgSkillItems.length > 0 && skillSettings !== null}
        onOpenChange={setSkillsPickerOpen}
        title="Org skills & plugin rules"
        description="Toggle org-managed skills and plugin prompt rules for your chats."
        ariaLabel="Org skills"
        size="md"
        footer={
          <Button variant="primary" onClick={() => setSkillsPickerOpen(false)}>
            Done
          </Button>
        }
      >
        {skillSettings ? (
          <div className="stack">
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
              Opting out also updates your devices on the next MCP &amp; skills sync.
            </span>
          </div>
        ) : null}
      </Dialog>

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

function isAutoOpenableArtifact(artifact: Artifact): boolean {
  if (artifact.kind !== 'code') return true
  const lineCount = artifact.content.length === 0 ? 0 : artifact.content.split('\n').length
  return lineCount >= 10 || artifact.content.length >= 360
}

function shortChatPath(path: string): string {
  const parts = path.replace(/\/+$/, '').split('/').filter(Boolean)
  if (parts.length <= 2) return path
  return `…/${parts.slice(-2).join('/')}`
}

function shortChatModel(modelId: string): string {
  const idx = modelId.lastIndexOf('/')
  return idx >= 0 ? modelId.slice(idx + 1) : modelId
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
