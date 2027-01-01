import { Fragment, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ClipboardEvent, DragEvent, FormEvent, KeyboardEvent } from 'react'
import { isOwnerAgent } from '@morehelm/shared'
import type {
  Artifact,
  AtMentionItem,
  BrowserBridgeStatus,
  ChatAttachment,
  ChatMessage,
  Conversation,
  HarnessId,
  OwnerAgentId,
  PlanUsage,
  ConversationApprovalMode,
  ConversationContext,
  ModelSwitchWarning,
  ComputerUseFirstAction,
  ConversationCheckpoint,
  Device,
  DeviceAgentHealth,
  DeviceProviders,
  DeviceSandboxMode,
  DeviceSandboxNetwork,
  McpServer,
  MemoryCategory,
  MessagePart,
  MessageToolPart,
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
} from '@morehelm/shared'
import { ALLOW_FOR_CHAT_OPTION_ID, MAX_MEMORY_CONTENT_LENGTH, MEMORY_CATEGORIES, contextMeterReading, filterAtMentions, filterSlashCompletions, findOAuthConnectorPreset, firstPromptPlaceholder, isNativeOAuthConnectorProvider, isPendingMemory, modelFactsLine, modelSwitchWarning, slashCommandQuery, stripMemoryFences, stripNextPromptsBlocks } from '@morehelm/shared'
import {
  ATTACHMENT_ACCEPT,
  ApiError,
  branchConversationMessage,
  cancelEphemeralRun,
  cancelQueuedPrompt,
  sendQueuedPrompt,
  cancelRun,
  consumePendingScreenshot,
  conversationExportUrl,
  createAssistant,
  createMemory,
  deleteAttachment,
  deleteMemory,
  ensureCsrfToken,
  errorMessage,
  forkConversation,
  getActivepiecesStatus,
  getAttachment,
  getBrowserBridgeStatus,
  getConversationContext,
  getDeviceAgents,
  getDeviceGitStatus,
  getDeviceProviders,
  getPlanUsage,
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
  subscribeActiveRun,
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
import { composerModeState } from '../composer-mode.js'
import { usePersistedEffort } from '../composer-effort.js'
import { RunStatsBadge } from './RunStatsBadge.js'
import { placeMemorySuggestions } from '../memory-suggestions.js'
import {
  chatShortcut,
  composerSubmitAction,
  isWorkspaceMoreTab,
  restoredDraft,
  savedReplyArrived,
  scrollPaneToBottom,
  shouldFollowOutput,
  shouldShowJumpToLatest,
  withoutLastReply,
  withUnsavedPrompt,
  quoteIntoDraft,
  recallPrompt,
  workspaceMoreLabel,
  type WorkspacePanelTab,
} from '../chat-behavior.js'
import { appendSideChatToComposer } from '../side-chat.js'
import { onConnectionResumed } from '../connection-recovery.js'
import {
  composerDeviceReadiness,
  deviceStatusDotState,
  modelListNote,
} from '../device-state.js'
import {
  classifyActionableError,
  dispatchSettingsNavigation,
  type ErrorRecoveryActionKind,
} from '../error-recovery.js'
import {
  STOP_LANDED_CLICK_GUARD_MS,
  extractAutoSavedMemoriesFromEvent,
  isStopClickGuarded,
  reorderQueueItems,
  type AutoSavedMemoryChipItem,
} from '../ux-wave2.js'
import { AtAutocompleteMenu, SlashAutocompleteMenu } from './ComposerAutocomplete.js'
import { BrandMark } from './BrandMark'
import { QueuedPromptsTray } from './QueuedPromptsTray.js'
import { DiffPreview, isDiffTool } from './DiffView.js'
import { CopyButton } from './CopyButton.js'
import { QuoteSelection, selectedReply } from './QuoteSelection.js'
import { ReplyTimeline } from './ReplyTimeline.js'
import { ConversationFiles } from './ConversationFiles.js'
import { loadDraft, saveDraft } from '../drafts.js'
import { attachmentContextWarning, isPastedText, pastedTextFile } from '../large-paste.js'
import { ArtifactsPanel } from './Artifacts.js'
import { Model3dCard, Model3dWorkspace } from './Model3dWorkspace.js'
import { describeModel3dSelection, type Model3dSelection } from '../model3d-helpers.js'
import { BrowserPanel } from './Browser.js'
import {
  ComposerControls,
  type ComposerConnectorItem,
  type ComposerEffort,
  type ComposerResponseStyle,
} from './ComposerControls.js'
import { loadConnectedApps, mcpToolRows, useSkillChoices, type ConnectedHubConnector } from './composerTools.js'
import { ComposerSetup } from './ComposerSetup.js'
import { DesktopPanel } from './Desktop.js'
import { DictationButton } from './DictationButton.js'
import { FilesPanel } from './Files.js'
import { FolderPickerModal } from './FolderPickerModal.js'
import { ChatWorktree } from './ChatWorktree.js'
import { ChatCommands } from './ProjectCommands.js'
import { GitDiffPane } from './GitDiffPane.js'
import { ReplyChangesCard } from './ReplyChangesCard.js'
import { QuestionCard, type QuestionRequest } from './QuestionCard.js'
import { formatDiffComments, type DiffComment } from '../diff-comments.js'
import { ContextCircle } from './ContextCircle.js'
import { ContextInspector } from './ContextInspector.js'
import { downloadArtifactFile } from './InlineArtifactCard.js'
import { MarkdownView } from './MarkdownView.js'
import { SideChatPane } from './SideChatPane.js'
import { useChatPendingTerminalLaunch } from '../use-open-device-terminal.js'
import { TerminalPanel } from './Terminal.js'
import { VoiceModeControls } from './VoiceModeControls.js'
import {
  EMPTY_REPLY_TIMELINE,
  extractArtifactsFromMessages,
  reduceReplyTimeline,
  timelineHasSteps,
  timelineText,
  timelineTools,
} from '@morehelm/shared'
import {
  Banner,
  Button,
  ButtonGroup,
  Dialog,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuSeparator,
  Icon,
  ResizeHandle,
  StatusDot,
  Tag,
  Textarea,
  Tooltip,
  useResizablePane,
  ListRow,
  SectionCard,
} from '../ui/index.js'
import { clampPaneWidth } from '../ui/resize.js'

export type WorkspaceRightTab = WorkspacePanelTab

export interface InitialChatDraft {
  text: string
  files: File[]
  effort?: ComposerEffort
}

interface ChatProps {
  conversation: Conversation
  device: Device | null
  deviceHealth?: Record<string, DeviceAgentHealth>
  /** Signed-in user's initials for the user avatar tile (avoids duplicate "You" + "User"). */
  userInitials?: string
  /** Open Settings -> Account / Browser & memory from auto-saved memory chips. */
  onOpenMemorySettings?: () => void
  /** Projects for the conversation assignment picker. */
  projects: Project[]
  onRunFinished: () => void
  /** The conversation's model changed; the parent keeps its copy in step. */
  onModelChanged?: (model: string | null) => void
  onAgentChanged?: (conversation: Conversation) => void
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
  /** A 3D model to open full screen beside this chat. */
  initialModelId?: string | null
  /** Called once initialModelId has been applied. */
  onInitialModelConsumed?: () => void
  /** Called once initialWorkspaceTab has been applied. */
  onInitialWorkspaceTabConsumed?: () => void
  /** True when the desktop left sidebar is collapsed. */
  sidebarCollapsed?: boolean
  /** Open or expand the left sidebar. */
  onOpenSidebar?: () => void
  /** True when rendered in a focused standalone pop-out window (`?popout=1`). */
  popoutMode?: boolean
  /** Pop this conversation out into a standalone window. */
  onPopout?: () => void
  /** Return from standalone pop-out mode to the full workspace shell. */
  onExitPopout?: () => void
  /** Start a brand new conversation pre-targeted at another device. */
  onStartNewChatOnDevice?: (deviceId: string) => void
  /** Open the Devices management view. */
  onOpenDevices?: () => void
  /** Optional Settings deep-link callbacks for actionable error recovery cards. */
  onOpenSubscriptions?: () => void
  onOpenModels?: () => void
  onOpenRemoteAccess?: () => void
  /** Role permissions used to keep actionable error recovery buttons accurate for members vs admins. */
  canManageProviders?: boolean
  canManageRemoteAccess?: boolean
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
  /** Incremented by the shell keyboard shortcut (Cmd/Ctrl+.) to toggle the workspace panel. */
  workspaceToggleTick?: number
  /** Focus the composer once on mount when opened via an explicit handoff (e.g. Use in chat). */
  autoFocusComposer?: boolean
  /** Called once autoFocusComposer has been applied. */
  onAutoFocusComposerConsumed?: () => void
}

interface CitationSource {
  title: string
  url: string
  host: string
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

function extractWebSearchCitations(tools: readonly MessageToolPart[]): CitationSource[] {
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


/** Avatar tile for a message row: the MoreHelm mark for the assistant, user initials
 *  for user messages (avoiding duplicate "You" + "User"), and a label tile for tools. */
function MessageAvatar({ role, initials }: { role: string; initials?: string }) {
  if (role === 'assistant') {
    return (
      <span className="msg-avatar assistant" aria-hidden="true">
        <BrandMark size={18} />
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
      {role === 'user' ? (
        initials ? initials : <Icon name="user" size={14} />
      ) : role === 'tool' ? (
        '{}'
      ) : (
        role.slice(0, 1).toUpperCase()
      )}
    </span>
  )
}

function messageRoleLabel(role: string): string {
  if (role === 'user') return 'You'
  if (role === 'assistant') return 'MoreHelm'
  if (role === 'system') return 'System'
  return role
}

function formatMessageTime(iso: string | undefined): string {
  if (!iso) return ''
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return ''
  return parsed.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

/** After a run ends: how often, and how many times, to look for its saved reply. */
const SAVED_REPLY_RETRY_MS = 700
const SAVED_REPLY_ATTEMPTS = 8
/** The wait before reconnecting grows by this much, up to the try that also tells the reader. */
const RECONNECT_MS = 1000
const RECONNECT_NOTICE_ATTEMPT = 6

export function Chat({
  conversation,
  device,
  deviceHealth = {},
  userInitials,
  onOpenMemorySettings,
  projects,
  onRunFinished,
  onModelChanged,
  onAgentChanged,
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
  initialModelId = null,
  onInitialModelConsumed,
  onInitialWorkspaceTabConsumed,
  sidebarCollapsed = false,
  onOpenSidebar,
  popoutMode = false,
  onPopout,
  onExitPopout,
  onStartNewChatOnDevice,
  onOpenDevices,
  onOpenSubscriptions,
  onOpenModels,
  onOpenRemoteAccess,
  canManageProviders = true,
  canManageRemoteAccess = true,
  onOpenResearch,
  droppedFolderPath = null,
  onDroppedFolderConsumed,
  onDeviceUpdated,
  terminalAvailable = false,
  filesAvailable = false,
  browserAvailable = false,
  desktopAvailable = false,
  workspaceToggleTick = 0,
  autoFocusComposer = false,
  onAutoFocusComposerConsumed,
}: ChatProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([])
  /** The in-flight reply, in order; `replyRef` is the copy the stream handler folds into. */
  const [liveParts, setLiveParts] = useState<readonly MessagePart[]>([])
  const replyRef = useRef(EMPTY_REPLY_TIMELINE)
  const streamText = useMemo(() => timelineText(liveParts), [liveParts])
  /** A finished reply shown from local state until the hub's saved copy replaces it. */
  const pendingReplyRef = useRef<{ message: ChatMessage; attempts: number } | null>(null)
  /** The hub's id of the prompt being answered; null until it is known. */
  const promptIdRef = useRef<string | null>(null)
  /** The prompt on its way to the hub. */
  const sendingRef = useRef<Promise<unknown> | null>(null)
  const [permission, setPermission] = useState<PermissionState | null>(null)
  const [questions, setQuestions] = useState<QuestionRequest[]>([])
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
  // The unsent message survives switching chats; temporary chats keep nothing.
  const draftOwner = conversation.ephemeral ? undefined : currentUserId
  const [savedDraft] = useState(() => (draftOwner ? loadDraft(draftOwner, conversation.id) : null))
  const [input, setInput] = useState(savedDraft?.text ?? '')
  const [diffComments, setDiffComments] = useState<DiffComment[]>(savedDraft?.comments ?? [])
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
  const [autoSavedByMsgId, setAutoSavedByMsgId] = useState<Record<string, AutoSavedMemoryChipItem[]>>({})
  const pendingAutoSavedRef = useRef<AutoSavedMemoryChipItem[]>([])
  const [undoneMemoryIds, setUndoneMemoryIds] = useState<Set<string>>(() => new Set())
  const [memoryActionBusyId, setMemoryActionBusyId] = useState<string | null>(null)
  const [rememberDialogOpen, setRememberDialogOpen] = useState(false)
  const [rememberDraft, setRememberDraft] = useState('')
  const [rememberCategory, setRememberCategory] = useState<MemoryCategory>('fact')
  const [rememberSaving, setRememberSaving] = useState(false)
  const [rememberError, setRememberError] = useState('')
  const [memoryNotice, setMemoryNotice] = useState('')

  const ownsSavedChat = !conversation.ephemeral && !conversation.sharedWithMe
  const { suggestions: memorySuggestions, lastSuggestingId } = useMemo(
    () => placeMemorySuggestions(messages, pendingMemories),
    [messages, pendingMemories],
  )

  async function refreshPendingMemories(isCurrent: () => boolean = () => true) {
    try {
      const res = await getMemories()
      if (!isCurrent()) return
      setPendingMemories(
        res.enabled
          ? res.memories.filter(
              (m) => isPendingMemory(m) && m.sourceConversationId === conversation.id,
            )
          : [],
      )
    } catch {
      /* best-effort inline suggestions */
    }
  }

  // Runs again when the saved copy of a suggesting reply arrives, because the
  // hub stores the suggestions together with it.
  useEffect(() => {
    if (!ownsSavedChat || !lastSuggestingId) {
      setPendingMemories([])
      return
    }
    let current = true
    void refreshPendingMemories(() => current)
    return () => {
      current = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversation.id, ownsSavedChat, lastSuggestingId])

  async function handleApprovePendingMemory(memory: UserMemory) {
    if (memoryActionBusyId) return
    setMemoryActionBusyId(memory.id)
    try {
      await updateMemory(memory.id, { enabled: true })
      setPendingMemories((prev) => prev.filter((item) => item.id !== memory.id))
      setMemoryNotice('Saved to your memory.')
    } catch (err) {
      setError(errorMessage(err))
      void refreshPendingMemories()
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
      void refreshPendingMemories()
    } finally {
      setMemoryActionBusyId(null)
    }
  }

  async function handleUndoAutoSavedMemories(items: readonly AutoSavedMemoryChipItem[]) {
    if (memoryActionBusyId || items.length === 0) return
    setMemoryActionBusyId(items[0]!.id)
    try {
      await Promise.all(items.map((item) => deleteMemory(item.id)))
      setUndoneMemoryIds((prev) => {
        const next = new Set(prev)
        for (const item of items) next.add(item.id)
        return next
      })
      setMemoryNotice(items.length === 1 ? 'Removed saved memory.' : `Removed ${items.length} saved memories.`)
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
      setMemoryNotice('Saved to your memory.')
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
  const [approvalMode, setApprovalMode] = useState<ConversationApprovalMode>(
    conversation.approvalMode ?? 'ask',
  )
  const [modeBusy, setModeBusy] = useState(false)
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
  const [mcpBusy, setMcpBusy] = useState(false)
  const { orgSkills, orgPlugins, skills } = useSkillChoices(conversation.orgId, running, (message) => setError(message))
  const [projectId, setProjectId] = useState<string | null>(conversation.projectId ?? null)
  const [projectBusy, setProjectBusy] = useState(false)
  const [projectDialogOpen, setProjectDialogOpen] = useState(false)
  const [renameDialogOpen, setRenameDialogOpen] = useState(false)
  const [renameDraft, setRenameDraft] = useState(conversation.title)
  const [renameBusy, setRenameBusy] = useState(false)
  const [workspaceOpen, setWorkspaceOpen] = useState(false)
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceRightTab>('overview')
  const [sideChatMounted, setSideChatMounted] = useState(false)
  const [pendingSideChatQuote, setPendingSideChatQuote] = useState<{ text: string; nonce: number } | null>(null)
  const [terminalActivated, setTerminalActivated] = useState(false)
  const [browserActivated, setBrowserActivated] = useState(false)
  const [gitChangedCount, setGitChangedCount] = useState(0)
  const [liveSuggestedPrompts, setLiveSuggestedPrompts] = useState<string[]>([])
  const [dismissedSuggestionsForId, setDismissedSuggestionsForId] = useState<string | null>(null)
  const pendingSuggestedPromptsRef = useRef<string[]>([])
  const stopLandedAtRef = useRef<number | null>(null)
  const stopGuardTimerRef = useRef<number | null>(null)
  const [stopGuardActive, setStopGuardActive] = useState(false)
  // Saved commands each get their own shell, which stays while the panel is open.
  const [commandTerms, setCommandTerms] = useState<
    Array<{ id: string; name: string; run: number; input: string }>
  >([])
  const [activeTerm, setActiveTerm] = useState<string | null>(null)
  const [previewUrl, setPreviewUrl] = useState('')
  useEffect(() => {
    if (workspaceOpen) return
    setCommandTerms([])
    setActiveTerm(null)
    setSideChatMounted(false)
  }, [workspaceOpen])
  useChatPendingTerminalLaunch(device?.id, terminalAvailable, (command) => {
    setCommandTerms((terms) => [
      ...terms.filter((t) => t.id !== 'opencode-setup'),
      { id: 'opencode-setup', name: 'OpenCode', run: Date.now(), input: `${command}\n` },
    ])
    setActiveTerm('opencode-setup')
    openWorkspaceTab('terminal')
  })
  const [workspaceExpanded, setWorkspaceExpanded] = useState(false)
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null)
  const userClosedArtifactsRef = useRef(false)
  const messagesHydratedForConvRef = useRef<string | null>(null)
  const stored3dHydratedForConvRef = useRef<string | null>(null)
  const seenArtifactIdsRef = useRef<Set<string>>(new Set())
  const seenStored3dIdsRef = useRef<Set<string>>(new Set())
  const turnSeqRef = useRef(0)
  const autoOpenedTurnRef = useRef<number | null>(null)

  const [effort, setEffort] = usePersistedEffort()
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
    storageKey: 'morehelm-pane-chat-side',
    defaultWidth: 476,
    minWidth: 320,
    maxWidth: 760,
    direction: 'right',
    maxViewportRatio: 0.58,
  })
  const defaultModel3dChatWidth = clampPaneWidth(
    Math.round((typeof window !== 'undefined' ? window.innerWidth : 1440) * 0.31),
    360,
    480,
  )
  const model3dChatPane = useResizablePane({
    storageKey: 'morehelm-pane-model3d-chat',
    defaultWidth: defaultModel3dChatWidth,
    minWidth: 320,
    maxWidth: 680,
    direction: 'right',
    maxViewportRatio: 0.55,
  })
  function openWorkspaceTab(tab: WorkspaceRightTab) {
    if (tab === 'artifacts') userClosedArtifactsRef.current = false
    if (tab === 'side-chat') setSideChatMounted(true)
    if (tab === 'terminal') setTerminalActivated(true)
    if (tab === 'browser') setBrowserActivated(true)
    setWorkspaceTab(tab)
    setWorkspaceOpen(true)
  }
  function handleCloseWorkspacePanel() {
    if (workspaceTab === 'artifacts') {
      userClosedArtifactsRef.current = true
    }
    setSideChatMounted(false)
    setWorkspaceOpen(false)
    setWorkspaceExpanded(false)
  }
  const lastWorkspaceToggleTickRef = useRef(workspaceToggleTick)
  useEffect(() => {
    if (workspaceToggleTick <= lastWorkspaceToggleTickRef.current) return
    lastWorkspaceToggleTickRef.current = workspaceToggleTick
    if (workspaceOpen) {
      if (workspaceTab === 'artifacts') userClosedArtifactsRef.current = true
      setSideChatMounted(false)
      setWorkspaceOpen(false)
      setWorkspaceExpanded(false)
    } else {
      userClosedArtifactsRef.current = false
      setWorkspaceOpen(true)
    }
  }, [workspaceToggleTick, workspaceOpen, workspaceTab])
  function handleToggleSideChat() {
    if (workspaceOpen && workspaceTab === 'side-chat') {
      setSideChatMounted(false)
      setWorkspaceOpen(false)
      setWorkspaceExpanded(false)
      return
    }
    setSideChatMounted(true)
    setWorkspaceTab('side-chat')
    setWorkspaceOpen(true)
  }
  function handleCloseSideChat() {
    setSideChatMounted(false)
    if (workspaceTab === 'side-chat') {
      setWorkspaceOpen(false)
      setWorkspaceExpanded(false)
    }
  }
  function handleInsertFromSideChat(replyText: string) {
    setInput((current) => appendSideChatToComposer(current, replyText))
    requestAnimationFrame(() => {
      const box = composerRef.current
      box?.focus()
      box?.setSelectionRange(box.value.length, box.value.length)
    })
  }
  function handleAskInSideChat(selectedText: string) {
    if (!canUseSideChat || !sideChatEphemeralAllowed) return
    setPendingSideChatQuote({ text: selectedText, nonce: Date.now() })
    setSideChatMounted(true)
    setWorkspaceTab('side-chat')
    setWorkspaceOpen(true)
  }
  function handleSelectSuggestedPrompt(promptText: string, messageId: string) {
    setDismissedSuggestionsForId(messageId)
    setLiveSuggestedPrompts([])
    pendingSuggestedPromptsRef.current = []
    setInput((current) => {
      const trimmed = current.trimEnd()
      return trimmed ? `${trimmed}\n\n${promptText}` : promptText
    })
    requestAnimationFrame(() => {
      const box = composerRef.current
      box?.focus()
      box?.setSelectionRange(box.value.length, box.value.length)
    })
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
  const [pendingAttachments, setPendingAttachments] = useState<ChatAttachment[]>(savedDraft?.attachments ?? [])
  const pendingAttachmentsRef = useRef(pendingAttachments)
  pendingAttachmentsRef.current = pendingAttachments
  const [attachError, setAttachError] = useState('')
  const [attaching, setAttaching] = useState(false)
  useEffect(() => {
    if (draftOwner) {
      saveDraft(draftOwner, conversation.id, { text: input, attachments: pendingAttachments, comments: diffComments })
      window.dispatchEvent(new Event('morehelm:draft-changed'))
    }
  }, [draftOwner, conversation.id, input, pendingAttachments, diffComments])

  useEffect(() => {
    return () => {
      if (stopGuardTimerRef.current !== null) window.clearTimeout(stopGuardTimerRef.current)
    }
  }, [])
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  /** Bump to reload the file tree and git status after a run finishes. */
  const [filesRefreshKey, setFilesRefreshKey] = useState(0)
  /** Bump mid-run when a CAD tool result arrives so stored 3D models refresh immediately. */
  const [stored3dRefreshKey, setStored3dRefreshKey] = useState(0)
  /** The 3D model open full screen, if any. */
  const [modelFocusId, setModelFocusId] = useState<string | null>(null)
  const [modelChatOpen, setModelChatOpen] = useState(false)
  const [modelChatDesktopOpen, setModelChatDesktopOpen] = useState(true)
  const modelUnsavedRef = useRef(false)
  const setModelUnsaved = useCallback((unsaved: boolean) => {
    modelUnsavedRef.current = unsaved
  }, [])
  /** The part selected in that view; the next message is about it. */
  const [modelSelection, setModelSelection] = useState<Model3dSelection | null>(null)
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
  const recalledRef = useRef<number | null>(null)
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
    // Already full screen: show the new model there, unless that would drop unsaved hand edits.
    setModelFocusId((current) => (current && !modelUnsavedRef.current ? newest.id : current))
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
        const content = stripNextPromptsBlocks(stripMemoryFences(msg.content))
        if (prev && prev.turnSeq === turnSeqRef.current && prev.content === trimmed) {
          return { id: prev.id, content }
        }
        const resolved = { turnSeq: turnSeqRef.current, content: trimmed, id: msg.id }
        stableVoiceMessageRef.current = resolved
        return { id: msg.id, content }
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
  const runningRef = useRef(false)
  const contextFetchGenRef = useRef(0)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  // Whether new output should pull the transcript down. The ref is read by the
  // scroll effect; the state only drives the "jump to latest" button.
  const followOutputRef = useRef(true)
  const lastScrollTopRef = useRef(0)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const [followingOutput, setFollowingOutput] = useState(true)
  const [busyNotice, setBusyNotice] = useState(false)

  // Load persisted history whenever the conversation changes.
  useEffect(() => {
    let cancelled = false
    contextFetchGenRef.current += 1
    const contextGen = contextFetchGenRef.current
    setMessages([])
    setLiveParts([])
    setFollowOutput(true)
    lastScrollTopRef.current = 0
    replyRef.current = EMPTY_REPLY_TIMELINE
    pendingReplyRef.current = null
    setPermission(null)
    setQuestions([])
    setComputerApproval(null)
    setComputerApprovalNotice('')
    setUsage(null)
    setLiveSuggestedPrompts([])
    setDismissedSuggestionsForId(null)
    pendingSuggestedPromptsRef.current = []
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
    setWorkspaceOpen(false)
    setWorkspaceExpanded(false)
    setSideChatMounted(false)
    setLiveSuggestedPrompts([])
    setDismissedSuggestionsForId(null)
    pendingSuggestedPromptsRef.current = []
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
          setMessages((shown) =>
            // A reply followed since then brings its saved part itself.
            runningRef.current && !shown.some((message) => message.id.startsWith('local-user-'))
              ? withoutLastReply(loaded)
              : withUnsavedPrompt(loaded, shown),
          )
          // Opened or reloaded while the agent works: pick its reply up from the start.
          if (!isEphemeral && !conversation.sharedWithMe && !runningRef.current) followActiveRun()
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          messagesHydratedForConvRef.current = conversation.id
          setError(errorMessage(err))
        }
      })

    setQueuedPrompts([])
    waitingIdsRef.current = []
    followNextRef.current = false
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
    if (conversation.harness === 'mock' || !conversation.deviceId) {
      setProviders(null)
      setModelsLoading(false)
      return
    }
    let cancelled = false
    setModelsLoading(true)
    getDeviceProviders(conversation.deviceId, undefined, conversation.harness)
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

  // Claude and Codex, when the computer has them and it is this person's own.
  const [ownAgents, setOwnAgents] = useState<OwnerAgentId[]>([])
  const canHaveOwnAgents =
    device?.kind === 'open-terminal' && !conversation.sharedWithMe && !conversation.ephemeral
  useEffect(() => {
    setOwnAgents([])
    if (!canHaveOwnAgents || !conversation.deviceId) return
    let cancelled = false
    getDeviceAgents(conversation.deviceId)
      .then((found) => {
        if (!cancelled) setOwnAgents(found.agents.map((row) => row.harness))
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [conversation.id, conversation.deviceId, canHaveOwnAgents])

  // What the agent last reported of the plan; asked again as each run starts and ends.
  const [planUsage, setPlanUsage] = useState<PlanUsage | null>(null)
  useEffect(() => {
    setPlanUsage(null)
    if (!canHaveOwnAgents || !conversation.deviceId || !isOwnerAgent(conversation.harness)) return
    let cancelled = false
    getPlanUsage(conversation.deviceId, conversation.harness)
      .then((found) => {
        if (!cancelled) setPlanUsage(found.usage)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [conversation.id, conversation.deviceId, conversation.harness, canHaveOwnAgents, running])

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

  async function handleAgentChange(next: HarnessId) {
    if (modelBusy || running || next === conversation.harness) return
    setModelBusy(true)
    try {
      // OpenCode starts on the default a new chat would, as the new chat screen sends it.
      const chosen =
        next === 'opencode' && conversation.deviceId
          ? (await getDeviceProviders(conversation.deviceId).catch(() => null))?.chatDefault?.model
          : undefined
      const updated = await updateConversation(conversation.id, {
        harness: next,
        ...(chosen ? { model: chosen } : {}),
      })
      setModel(updated.model ?? null)
      setLastContext(null)
      setLiveContext(null)
      onAgentChanged?.(updated)
      await reloadMessages()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setModelBusy(false)
    }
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
   * Change plan and approval mode in one request, so no run can start with
   * half of it. Applies from the next run, like the model picker; a rejected
   * change restores the previous one and shows the reason.
   */
  async function handleModeChange(next: { planMode: boolean; approvalMode: ConversationApprovalMode }) {
    if (modeBusy || running || conversation.ephemeral || conversation.sharedWithMe) return
    const previous = { planMode, approvalMode }
    // Plan reads only, so the agent does not get the desktop as well.
    const dropComputerUse = next.planMode && computerUse
    setModeBusy(true)
    setPlanMode(next.planMode)
    setApprovalMode(next.approvalMode)
    try {
      const updated = await updateConversation(conversation.id, {
        ...next,
        ...(dropComputerUse ? { computerUse: false } : {}),
      })
      setPlanMode(updated.planMode ?? false)
      setApprovalMode(updated.approvalMode ?? 'ask')
      onPlanModeChanged?.(updated.planMode ?? false)
      onApprovalModeChanged?.(updated.approvalMode ?? 'ask')
      if (dropComputerUse) {
        setComputerUse(updated.computerUse ?? false)
        onComputerUseChanged?.(updated.computerUse ?? false)
      }
    } catch (err) {
      setPlanMode(previous.planMode)
      setApprovalMode(previous.approvalMode)
      setError(errorMessage(err))
    } finally {
      setModeBusy(false)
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
    void loadConnectedApps().then((list) => {
      if (active) setConnectedHubConnectors(list)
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
    if (!initialModelId) return
    setModelFocusId(initialModelId)
    setModelChatOpen(false)
    onInitialModelConsumed?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialModelId])

  function openModel(id: string) {
    // Unsaved hand edits keep the model that has them; Close asks before dropping them.
    if (!modelUnsavedRef.current) setModelFocusId(id)
    setModelChatOpen(false)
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
      // Plan reads only, so turning the desktop on leaves it.
      const leavePlan = next && planMode
      const updated = await updateConversation(conversation.id, {
        computerUse: next,
        ...(leavePlan ? { planMode: false } : {}),
      })
      if (leavePlan) {
        setPlanMode(updated.planMode ?? false)
        onPlanModeChanged?.(updated.planMode ?? false)
      }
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

  /** Re-read the scroll position; false once the reader has moved up from the end. */
  function syncFollowOutput(pane: HTMLDivElement): boolean {
    const follow = shouldFollowOutput({
      following: followOutputRef.current,
      previousTop: lastScrollTopRef.current,
      scrollTop: pane.scrollTop,
      scrollHeight: pane.scrollHeight,
      clientHeight: pane.clientHeight,
    })
    lastScrollTopRef.current = pane.scrollTop
    if (follow !== followOutputRef.current) setFollowOutput(follow)
    return follow
  }

  // Keep the transcript pinned to the bottom while content streams in, unless
  // the reader has scrolled up. Skipped while a search deep link is pending: the highlight effect
  // below owns the scroll position until it has landed on the message.
  useEffect(() => {
    const pane = scrollRef.current
    if (highlightMessageId || !pane || !followOutputRef.current) return
    // The reader may have scrolled since the last scroll event was delivered.
    if (!syncFollowOutput(pane)) return
    pane.scrollTop = pane.scrollHeight
    lastScrollTopRef.current = pane.scrollTop
  }, [messages, liveParts, permission, computerApproval, highlightMessageId, pendingMemories, queuedPrompts])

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
      const generation = streamGenerationRef.current
      const turn = turnSeqRef.current
      const pending = pendingReplyRef.current
      const loaded = await listMessages(conversation.id)
      // The reader opened another chat, or sent the next prompt, meanwhile.
      if (
        streamGenerationRef.current !== generation ||
        turnSeqRef.current !== turn ||
        pendingReplyRef.current !== pending
      ) {
        return
      }
      if (!pending) {
        const shown = runningRef.current ? withoutLastReply(loaded) : loaded
        if (runningRef.current) promptIdRef.current = shown.at(-1)?.id ?? null
        setMessages(shown)
        return
      }
      if (savedReplyArrived(loaded, pending.message.content, promptIdRef.current)) {
        pendingReplyRef.current = null
        setMessages(loaded)
        // Another prompt, such as a queued one, has started since.
        if (loaded.at(-1)?.role === 'user') followActiveRun()
        return
      }
      // The run ends in this tab before the hub has saved the reply (always
      // so after Stop). Keep showing the local copy and look again shortly.
      setMessages([...withoutLastReply(loaded), pending.message])
      if (pending.attempts >= SAVED_REPLY_ATTEMPTS) return
      pending.attempts += 1
      window.setTimeout(() => {
        if (pendingReplyRef.current === pending) void reloadMessages()
      }, SAVED_REPLY_RETRY_MS)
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

  /** Promote/steer one queued prompt: tries Wave 4A steer endpoint when running, falling back to sendQueuedPrompt. */
  async function handleSendQueued(item: QueuedPrompt) {
    if (queueBusyId) return
    setQueueBusyId(item.id)
    setError('')
    try {
      if (running) {
        const csrf = await ensureCsrfToken().catch(() => '')
        const steerRes = await fetch(
          `/api/conversations/${encodeURIComponent(conversation.id)}/queue/${encodeURIComponent(item.id)}/steer`,
          {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              'content-type': 'application/json',
              ...(csrf ? { 'x-csrf-token': csrf } : {}),
            },
            body: '{}',
          },
        ).catch(() => null)
        if (steerRes && steerRes.ok) {
          const payload = (await steerRes.json().catch(() => null)) as
            | { queuedPrompts?: QueuedPrompt[] }
            | null
          if (payload && Array.isArray(payload.queuedPrompts)) {
            setQueuedPrompts(payload.queuedPrompts)
          } else {
            void reloadQueuedPrompts()
          }
          return
        }
        // Gracefully fall back to existing sendQueuedPrompt when Wave 4A steer endpoint is absent (404/405).
        if (steerRes && steerRes.status !== 404 && steerRes.status !== 405) {
          const data = (await steerRes.json().catch(() => null)) as { error?: string } | null
          throw new Error(data?.error || `Could not steer queued prompt (HTTP ${steerRes.status})`)
        }
      }
      const result = await sendQueuedPrompt(conversation.id, item.id)
      setQueuedPrompts(result.queuedPrompts)
    } catch (err) {
      setError(errorMessage(err))
      void reloadQueuedPrompts()
    } finally {
      setQueueBusyId(null)
    }
  }

  /** Reorder queued prompts locally and persist via Wave 4A reorder endpoint when available. */
  async function handleReorderQueued(item: QueuedPrompt, direction: 'up' | 'down') {
    if (queueBusyId) return
    const nextOrder = reorderQueueItems(queuedPrompts, item.id, direction)
    setQueuedPrompts(nextOrder)
    const activeIds = nextOrder
      .filter((entry) => entry.status === 'queued' || entry.status === 'paused')
      .map((entry) => entry.id)
    try {
      const csrf = await ensureCsrfToken().catch(() => '')
      const res = await fetch(
        `/api/conversations/${encodeURIComponent(conversation.id)}/queue/reorder`,
        {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'content-type': 'application/json',
            ...(csrf ? { 'x-csrf-token': csrf } : {}),
          },
          body: JSON.stringify({ itemIds: activeIds }),
        },
      ).catch(() => null)
      if (res && res.ok) {
        const data = (await res.json().catch(() => null)) as { queuedPrompts?: QueuedPrompt[] } | null
        if (data && Array.isArray(data.queuedPrompts)) setQueuedPrompts(data.queuedPrompts)
      }
    } catch {
      /* keep local order if endpoint is unavailable */
    }
  }

  /** Pull a queued prompt back into the main composer so the user can edit and resend/requeue it. */
  async function handleEditQueued(item: QueuedPrompt) {
    if (queueBusyId) return
    setQueueBusyId(item.id)
    setError('')
    try {
      await cancelQueuedPrompt(conversation.id, item.id)
      waitingIdsRef.current = waitingIdsRef.current.filter((id) => id !== item.id)
      setQueuedPrompts((current) => current.filter((entry) => entry.id !== item.id))
      setInput((current) => restoredDraft(item.text, current))
      requestAnimationFrame(() => {
        const box = composerRef.current
        if (!box) return
        box.focus()
        box.setSelectionRange(box.value.length, box.value.length)
      })
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setQueueBusyId(null)
    }
  }

  /** Add to the server's queue behind the reply that is running. */
  async function queuePrompt(
    text: string,
    attachments: ChatAttachment[],
    options: { context?: string; comments?: DiffComment[] } = {},
  ) {
    setError('')
    const generation = streamGenerationRef.current
    try {
      const result = await sendPrompt(
        conversation.id,
        [options.context, text].filter(Boolean).join('\n\n'),
        attachments.map((attachment) => attachment.id),
        { whileBusy: 'queue' },
      )
      if (streamGenerationRef.current !== generation) return
      const { queuedPrompt } = result
      if (queuedPrompt) setQueuedPrompts((current) => [...current, queuedPrompt])
      // The reply ended first, so the message started a run of its own.
      else followActiveRun()
    } catch (err) {
      if (streamGenerationRef.current !== generation) return
      setError(errorMessage(err))
      setInput((current) => restoredDraft(text, current))
      setPendingAttachments((current) => [...attachments, ...current])
      setDiffComments((current) => [...(options.comments ?? []), ...current])
    }
  }

  // A queued prompt that leaves the list has become the next turn: show its run.
  const waitingIdsRef = useRef<string[]>([])
  const followNextRef = useRef(false)
  useEffect(() => {
    const mine = queuedPrompts.filter((item) => item.conversationId === conversation.id)
    if (waitingIdsRef.current.some((id) => !mine.some((item) => item.id === id))) followNextRef.current = true
    waitingIdsRef.current = mine
      .filter((item) => item.status === 'queued' || item.status === 'paused')
      .map((item) => item.id)
    if (running) return
    if (followNextRef.current) {
      followNextRef.current = false
      followActiveRun()
      return
    }
    if (!mine.some((item) => item.status === 'queued')) return
    let stale = false
    const timer = window.setTimeout(() => {
      listQueuedPrompts(conversation.id)
        .then((list) => {
          if (!stale) setQueuedPrompts(list)
        })
        .catch(() => {
          /* the next run or reload reads the list again */
        })
    }, 2000)
    return () => {
      stale = true
      window.clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queuedPrompts, running, conversation.id])

  async function handleCancelQueued(item: QueuedPrompt) {
    if (queueBusyId) return
    setQueueBusyId(item.id)
    try {
      await cancelQueuedPrompt(conversation.id, item.id)
      waitingIdsRef.current = waitingIdsRef.current.filter((id) => id !== item.id)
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
    // Nobody is waiting for an answer any more.
    setPermission(null)
    setQuestions([])
    setComputerApproval(null)
    closeStreamRef.current?.()
    closeStreamRef.current = null

    const parts = replyRef.current.parts
    const content = timelineText(parts)
    const suggestedPrompts = pendingSuggestedPromptsRef.current
    pendingSuggestedPromptsRef.current = []
    const autoSavedForTurn = pendingAutoSavedRef.current
    pendingAutoSavedRef.current = []
    replyRef.current = EMPTY_REPLY_TIMELINE
    setLiveParts([])
    if (content.trim().length > 0 || timelineHasSteps(parts)) {
      const localId = `local-assistant-${Date.now()}`
      const message: ChatMessage = {
        id: localId,
        conversationId: conversation.id,
        role: 'assistant',
        content,
        parts: [...parts],
        ...(suggestedPrompts.length > 0 ? { suggestedPrompts } : {}),
        createdAt: new Date().toISOString(),
      }
      setMessages((current) => [...current, message])
      pendingReplyRef.current = { message, attempts: 0 }
      if (autoSavedForTurn.length > 0) {
        setAutoSavedByMsgId((prev) => ({ ...prev, [localId]: autoSavedForTurn }))
      }
    }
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
    const reply = reduceReplyTimeline(replyRef.current, event)
    if (reply !== replyRef.current) {
      replyRef.current = reply
      setLiveParts(reply.parts)
    }
    switch (event.type) {
      case 'tool.result': {
        const matchingTool = timelineTools(reply.parts)
          .reverse()
          .find((tool) => tool.id === event.id)
        if (
          event.ok !== false &&
          matchingTool &&
          /(?:cad_run_build123d|cad_ingest_model|morehelm[_-]?cad)/i.test(matchingTool.name)
        ) {
          setStored3dRefreshKey((key) => key + 1)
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
      case 'question.request':
        setQuestions((current) => [...current.filter((q) => q.id !== event.id), event])
        break
      case 'question.resolved':
        setQuestions((current) => current.filter((q) => q.id !== event.id))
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
      case 'done': {
        const nextPrompts = Array.isArray(event.suggestedPrompts)
          ? event.suggestedPrompts.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          : []
        pendingSuggestedPromptsRef.current = nextPrompts
        setLiveSuggestedPrompts(nextPrompts)
        setDismissedSuggestionsForId(null)
        const doneMemories = extractAutoSavedMemoriesFromEvent(event)
        if (doneMemories.length > 0) {
          pendingAutoSavedRef.current = [...pendingAutoSavedRef.current, ...doneMemories]
        }
        finishRun()
        break
      }
      case 'error':
        pendingSuggestedPromptsRef.current = []
        setLiveSuggestedPrompts([])
        setError(event.message)
        finishRun()
        break
      default: {
        // Wave 4A live `{ type: 'memory.saved', memories: SavedMemoryNotice[] }` event.
        const raw = event as { type?: string; memories?: unknown[] }
        if (raw.type === 'memory.saved') {
          const saved = extractAutoSavedMemoriesFromEvent(raw)
          if (saved.length > 0) {
            pendingAutoSavedRef.current = [...pendingAutoSavedRef.current, ...saved]
          }
          if (Array.isArray(raw.memories) && raw.memories.some((m) => (m as { enabled?: boolean })?.enabled === false)) {
            void refreshPendingMemories()
          }
        }
        break
      }
    }
  }

  async function handleAttachFiles(files: FileList | File[] | null) {
    if (!files || files.length === 0 || attaching || conversation.ephemeral) return false
    setAttaching(true)
    setAttachError('')
    try {
      for (const file of Array.from(files)) {
        const attachment = await uploadAttachment(conversation.id, file)
        setPendingAttachments((current) => [...current, attachment])
      }
      return true
    } catch (err: unknown) {
      setAttachError(errorMessage(err))
      return false
    } finally {
      setAttaching(false)
    }
  }

  /** Put a pasted file's text back in the box and drop the file. */
  async function handleShowAsText(attachment: ChatAttachment) {
    try {
      const { dataBase64 } = await getAttachment(conversation.id, attachment.id)
      const text = new TextDecoder().decode(Uint8Array.from(atob(dataBase64), (c) => c.charCodeAt(0)))
      setInput((current) => (current ? `${current}\n${text}` : text))
      await handleRemovePendingAttachment(attachment)
    } catch (err: unknown) {
      setAttachError(errorMessage(err))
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
      return
    }
    const text = event.clipboardData.getData('text/plain')
    const pasted = pastedTextFile(text)
    if (pasted) {
      event.preventDefault()
      void handleAttachFiles([pasted]).then((attached) => {
        if (!attached) setInput((current) => restoredDraft(text, current))
      })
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
      const started = await branchConversationMessage(conversation.id, message.id, nextText, attachmentIds)
      setEditingMessageId(null)
      setEditingText('')
      const idx = messages.findIndex((m) => m.id === message.id)
      if (idx >= 0) setMessages((current) => current.slice(0, idx))
      void reloadCheckpoints()
      await submitPromptText(nextText, message.attachments ?? [], {
        startedPromptId: started.messageId,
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
        startedPromptId: result.messageId,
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
          if (initialDraft.effort) setEffort(initialDraft.effort)
          await submitPromptText(initialDraft.text.trim(), uploaded, { effort: initialDraft.effort })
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

  useEffect(() => {
    if (!autoFocusComposer) return
    requestAnimationFrame(() => composerRef.current?.focus())
    onAutoFocusComposerConsumed?.()
  }, [autoFocusComposer, onAutoFocusComposerConsumed])

  // Consume a desktop screenshot-to-chat handoff (`?screenshot=<id>` or
  // `morehelm:screenshot` CustomEvent) straight into composer attachments (NEW-23).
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

  const canComment = !conversation.archivedAt && !conversation.sharedWithMe
  const addDiffComment = (comment: DiffComment) => setDiffComments((current) => [...current, comment])

  async function handleSend(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (isStopClickGuarded(stopLandedAtRef.current, Date.now())) return
    const text = input.trim()
    const attachments = pendingAttachments
    const action = composerSubmitAction({
      text,
      attachmentCount: attachments.length + diffComments.length,
      running: runningRef.current,
    })
    // Temporary chats have no server queue; the message waits in the box.
    if (action === 'queue' && conversation.ephemeral) {
      setBusyNotice(true)
      return
    }
    if (action === 'empty') return
    setInput('')
    setPendingAttachments([])
    // A slash command must stay at the start of the message.
    const slash = text.startsWith('/')
    const about = modelSelection && !slash ? describeModel3dSelection(modelSelection) : ''
    const comments = slash ? [] : diffComments
    if (!slash) setDiffComments([])
    const context = [formatDiffComments(comments), about].filter(Boolean).join('\n\n')
    if (action === 'queue') await queuePrompt(text, attachments, { context, comments })
    else await submitPromptText(text, attachments, { context, comments })
  }

  async function submitPromptText(
    text: string,
    attachments: ChatAttachment[],
    options: {
      startedPromptId?: string
      effort?: ComposerEffort
      context?: string
      comments?: DiffComment[]
      continueInterrupted?: boolean
    } = {},
  ) {
    if ((!text && !options.context && attachments.length === 0) || runningRef.current) return
    const sent = [options.context, text].filter(Boolean).join('\n\n')

    // A follow that is still opening would show this run twice.
    closeStreamRef.current?.()
    closeStreamRef.current = null
    setFollowOutput(true)
    setError('')
    replyRef.current = EMPTY_REPLY_TIMELINE
    setLiveParts([])
    pendingReplyRef.current = null
    promptIdRef.current = options.startedPromptId ?? null
    setPermission(null)
    setQuestions([])
    setComputerApproval(null)
    setComputerApprovalNotice('')
    setUsage(null)
    setLiveSuggestedPrompts([])
    setDismissedSuggestionsForId(null)
    pendingSuggestedPromptsRef.current = []
    // Clear the previous run's live reading immediately (including in
    // ephemeral chats) and advance the context-fetch generation so a
    // slow post-run fetch from an earlier run can never clobber this one.
    contextFetchGenRef.current += 1
    setLiveContext(null)
    const optimisticId = `local-user-${Date.now()}`
    setMessages((current) => [
      ...current,
      {
        id: optimisticId,
        conversationId: conversation.id,
        role: 'user',
        content: sent,
        ...(attachments.length > 0 ? { attachments } : {}),
        createdAt: new Date().toISOString(),
      },
    ])

    runningRef.current = true
    turnSeqRef.current += 1
    setRunning(true)
    const sendGeneration = streamGenerationRef.current
    try {
      if (options.startedPromptId) {
        // Regenerate already started the run on the server (#57); the
        // stream replays whatever it buffered in the meantime.
      } else if (conversation.ephemeral) {
        const sending = sendEphemeralPrompt(conversation.id, sent)
        sendingRef.current = sending
        await sending
      } else {
        const sending = sendPrompt(
          conversation.id,
          sent,
          attachments.map((attachment) => attachment.id),
          { effort: options.effort ?? effort, responseStyle, continueInterrupted: options.continueInterrupted },
        )
        sendingRef.current = sending
        const result = await sending
        promptIdRef.current = result.messageId ?? null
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
          // Sending stopped this page from looking for a reply that was still being saved.
          if (streamGenerationRef.current === sendGeneration) followActiveRun()
          return
        }
      }
    } catch (err) {
      // The reader opened another chat meanwhile; its state is not ours to change.
      if (streamGenerationRef.current !== sendGeneration) return
      setError(errorMessage(err))
      runningRef.current = false
      setRunning(false)
      setMessages((current) => current.filter((message) => message.id !== optimisticId))
      // Continue's text is not the person's: sent by hand it would go without the history.
      if (!options.continueInterrupted) setInput((current) => restoredDraft(text, current))
      setPendingAttachments((current) => [...attachments, ...current])
      setDiffComments((current) => [...(options.comments ?? []), ...current])
      // Refused because a reply is already running: show that one.
      if (!conversation.ephemeral) followActiveRun()
      return
    } finally {
      sendingRef.current = null
    }

    const subscribe = conversation.ephemeral ? subscribeEphemeralEvents : subscribeEvents
    const closeStream = subscribe(conversation.id, handleEvent, (err) => {
      if (!conversation.ephemeral && runningRef.current) {
        reconnectRun(err)
        return
      }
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

  /** Show the run that is going on in this chat, if any, or find it again after a lost connection. */
  function followActiveRun(attempt = 0) {
    closeStreamRef.current?.()
    let following = false
    closeStreamRef.current = subscribeActiveRun(
      conversation.id,
      handleEvent,
      (err) => reconnectRun(err, following ? 0 : attempt + 1),
      (active) => {
        if (attempt >= RECONNECT_NOTICE_ATTEMPT) setError('')
        if (!active) {
          // Nothing runs and everything is saved, maybe since the history was read.
          if (runningRef.current) void settleLostRun()
          else void reloadMessages()
          return
        }
        following = true
        // Everything since the start of the run comes again.
        replyRef.current = EMPTY_REPLY_TIMELINE
        setLiveParts([])
        setPermission(null)
        setQuestions([])
        setComputerApproval(null)
        promptIdRef.current = null
        if (!runningRef.current) {
          runningRef.current = true
          turnSeqRef.current += 1
          setRunning(true)
        }
        void reloadMessages()
      },
    )
  }

  /** The connection broke, not the run: a computer slept, a phone was locked, a network changed. */
  function reconnectRun(err: Error, attempt = 0) {
    if (err instanceof ApiError && [401, 403, 404].includes(err.status)) {
      setError(errorMessage(err))
      finishRun()
      return
    }
    if (attempt === RECONNECT_NOTICE_ATTEMPT) setError('The connection was lost. Trying again.')
    const timer = window.setTimeout(
      () => followActiveRun(attempt),
      RECONNECT_MS * Math.min(attempt + 1, RECONNECT_NOTICE_ATTEMPT),
    )
    // Whatever ends or replaces the stream also calls off the reconnect.
    closeStreamRef.current = () => window.clearTimeout(timer)
  }

  /** The run ended while the connection was down. Its reply is saved, unless the hub stopped. */
  async function settleLostRun() {
    finishRun()
    const generation = streamGenerationRef.current
    const loaded = await listMessages(conversation.id).catch(() => null)
    if (streamGenerationRef.current !== generation || runningRef.current) return
    if (loaded?.at(-1)?.role === 'user') setError('The connection was lost and no reply was saved.')
  }

  // App.tsx owns the single global connection recovery heartbeat; re-attach active runs on resume.
  const handleConnectionResumed = useEffectEvent(() => {
    if (conversation.ephemeral) return
    if (runningRef.current) {
      setError('')
      followActiveRun(0)
      return
    }
    if (/connection was lost/i.test(error)) {
      setError('')
      followActiveRun(0)
    }
  })

  useEffect(() => {
    return onConnectionResumed(() => {
      handleConnectionResumed()
    })
  }, [conversation.id, conversation.ephemeral])

  async function handleErrorRecoveryAction(kind: ErrorRecoveryActionKind) {
    if (kind === 'open_subscriptions') {
      if (onOpenSubscriptions) onOpenSubscriptions()
      else if (canManageProviders) dispatchSettingsNavigation('subscriptions')
      return
    }
    if (kind === 'open_models') {
      if (onOpenModels) onOpenModels()
      else if (canManageProviders) dispatchSettingsNavigation('models')
      return
    }
    if (kind === 'open_remote_access') {
      if (onOpenRemoteAccess) onOpenRemoteAccess()
      else if (canManageRemoteAccess) dispatchSettingsNavigation('remote-access')
      return
    }
    if (kind === 'open_devices') {
      if (onOpenDevices) onOpenDevices()
      else dispatchSettingsNavigation('devices')
      return
    }
    if (kind === 'use_screenshots') {
      openWorkspaceTab('desktop')
      return
    }
    // kind === 'retry'
    setError('')
    if (runningRef.current) {
      if (!conversation.ephemeral) followActiveRun(0)
      return
    }
    const draftText = input.trim()
    if (draftText.length > 0 && !conversation.archivedAt && !conversation.sharedWithMe) {
      const attachments = pendingAttachments
      setInput('')
      setPendingAttachments([])
      await submitPromptText(draftText, attachments)
      return
    }
    if (!conversation.ephemeral && !conversation.archivedAt && !conversation.sharedWithMe) {
      const lastUser = [...messages].reverse().find((m) => m.role === 'user' && !m.rewound)
      if (lastUser) {
        const resendText = lastUser.content.trim()
        const resendAttachments = lastUser.attachments ?? []
        const canResendDirectly = resendText.length > 0 || resendAttachments.length > 0
        if (lastUser.id.startsWith('local-user-')) {
          if (canResendDirectly) {
            setMessages((current) => current.filter((m) => m.id !== lastUser.id))
            await submitPromptText(lastUser.content, resendAttachments)
            return
          }
        } else {
          try {
            const result = await regenerateConversationMessage(conversation.id, lastUser.id)
            const userIdx = messages.findIndex((m) => m.id === lastUser.id)
            if (userIdx >= 0) setMessages((current) => current.slice(0, userIdx))
            void reloadCheckpoints()
            await submitPromptText(result.restoredText, result.restoredAttachments ?? [], {
              startedPromptId: result.messageId,
            })
            return
          } catch (err) {
            if (err instanceof ApiError && err.status === 404 && canResendDirectly) {
              setMessages((current) => current.filter((m) => m.id !== lastUser.id))
              await submitPromptText(lastUser.content, resendAttachments)
              return
            }
            setError(errorMessage(err))
            return
          }
        }
      }
    }
    composerRef.current?.focus()
  }

  async function handleStop() {
    if (!runningRef.current) return
    const turn = turnSeqRef.current
    const generation = streamGenerationRef.current
    // The hub can only stop a run it has accepted.
    await sendingRef.current?.catch(() => {})
    if (!runningRef.current) return
    try {
      if (conversation.ephemeral) await cancelEphemeralRun(conversation.id)
      else await cancelRun(conversation.id)
    } catch (err) {
      // A 404 means the run already ended, which is what the user wanted anyway.
      if (!(err instanceof ApiError && err.status === 404)) {
        // It is still running, so keep following it.
        setError(errorMessage(err))
        return
      }
    }
    // The next prompt, or another chat, may already be running here.
    if (turnSeqRef.current === turn && streamGenerationRef.current === generation) {
      stopLandedAtRef.current = Date.now()
      setStopGuardActive(true)
      if (stopGuardTimerRef.current !== null) window.clearTimeout(stopGuardTimerRef.current)
      stopGuardTimerRef.current = window.setTimeout(() => {
        stopGuardTimerRef.current = null
        setStopGuardActive(false)
      }, STOP_LANDED_CLICK_GUARD_MS)
      finishRun()
    }
  }

  async function handlePermission(optionId: string, options?: { allowForChat?: boolean }) {
    const request = permission
    if (!request) return
    setPermission(null)
    setQuestions([])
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

  const permissionCardRef = useRef<HTMLDivElement | null>(null)
  const handleChatKey = useEffectEvent((event: globalThis.KeyboardEvent) => {
    if (event.defaultPrevented || conversation.sharedWithMe) return
    const target = event.target instanceof HTMLElement ? event.target : null
    const field = target?.closest('.xterm, [data-terminal], input, textarea, select, [contenteditable]')
    const card = permissionCardRef.current?.getBoundingClientRect()
    const action = chatShortcut({
      key: event.key,
      mod: event.metaKey || event.ctrlKey,
      repeat: event.repeat,
      // Sending leaves focus in the message box, so an empty one does not count as typing.
      typing: Boolean(field) && !(field === composerRef.current && input === ''),
      overlayOpen:
        document.querySelector(
          '[aria-modal="true"], .ui-menu-content, .ui-popover-content, .slash-menu',
        ) !== null,
      running,
      editWaiting:
        permission !== null &&
        isDiffTool(permission.tool) &&
        card !== undefined &&
        card.top < window.innerHeight &&
        card.bottom > 0,
    })
    if (!action) return
    event.preventDefault()
    if (action === 'stop') void handleStop()
    else void handleDiffDecision(action)
  })
  useEffect(() => {
    window.addEventListener('keydown', handleChatKey)
    return () => window.removeEventListener('keydown', handleChatKey)
  }, [])

  const modelNote = device ? modelListNote(device, providers) : null

  /** One stretch of an assistant reply's text, with its artifact cards. */
  function renderReplyText(reply: string, messageId: string, artifactOffset: number) {
    const source = stripNextPromptsBlocks(stripMemoryFences(reply))
    if (!source.trim()) return null
    return (
      <div className="msg-content msg-markdown">
        <MarkdownView
          source={source}
          artifacts={artifacts}
          activeArtifactId={
            workspaceOpen && workspaceTab === 'artifacts' ? selectedArtifactId : null
          }
          onOpenArtifact={handleOpenArtifact}
          onDownloadArtifact={downloadArtifactFile}
          collapseArtifacts
          streaming={messageId === 'streaming'}
          messageId={messageId}
          artifactOffset={artifactOffset}
        />
      </div>
    )
  }

  /** Web sources a reply's search steps returned. */
  function renderSources(parts: readonly MessagePart[] | undefined) {
    const sources = extractWebSearchCitations(timelineTools(parts ?? []))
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
   * both MoreHelm's skill prompt block and OpenCode's native command/skill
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

  function quoteReply(text: string) {
    setInput((current) => quoteIntoDraft(current, text))
    requestAnimationFrame(() => {
      const box = composerRef.current
      box?.focus()
      box?.setSelectionRange(box.value.length, box.value.length)
    })
  }

  /** Up and Down bring back this chat's earlier prompts; true when the key was used. */
  function recallEarlierPrompt(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
    if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return false
    const box = event.currentTarget
    const step = recallPrompt({
      history: messages
        .filter((message) => message.role === 'user' && !message.rewound && message.content.trim())
        .map((message) => message.content),
      at: recalledRef.current,
      draft: input,
      key: event.key,
      caretAtEnd: box.selectionStart === input.length && box.selectionEnd === input.length,
    })
    if (!step) return false
    event.preventDefault()
    recalledRef.current = step.at
    setInput(step.text)
    // A recalled "/name" or "@name" must not open a picker that takes the arrows.
    setSlashDismissedFor(step.text)
    setAtDismissedFor(step.text)
    return true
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
    if (recallEarlierPrompt(event)) return
    // In an empty box, Cmd/Ctrl+Enter is left to the shortcut that accepts a waiting edit.
    if (permission && input === '' && (event.metaKey || event.ctrlKey)) return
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

  // A run's change card goes under its reply: the last message before the
  // next prompt. It renders nothing when the run changed no files.
  const changesUnder = new Map<string, ConversationCheckpoint[]>()
  for (const [anchorId, list] of checkpointsAfter) {
    let index = messages.findIndex((message) => message.id === anchorId)
    while (messages[index + 1] && messages[index + 1]!.role !== 'user') index += 1
    const replyId = messages[index]!.id
    changesUnder.set(replyId, [...(changesUnder.get(replyId) ?? []), ...list])
  }

  // A device run loads whatever that device's own sync delivered (#50/#71).
  const mcpRemoteDevice = device?.kind === 'open-terminal'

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


  const contextWarning = attachmentContextWarning(
    pendingAttachments,
    chosenModel?.context?.served ?? liveContext?.size ?? lastContext?.size,
  )
  const activeProjectName = projectId
    ? (projects.find((project) => project.id === projectId)?.name ?? null)
    : null
  const deviceSandbox: DeviceSandboxMode = device?.sandbox?.mode ?? 'none'
  // Temporary chats always ask, and cannot change that.
  const modeState = conversation.ephemeral
    ? null
    : composerModeState({
        planMode,
        approvalMode,
        sandbox: deviceSandbox,
        allowUnsandboxed: orgGovernance?.allowAutoApproveUnsandboxed !== false,
      })
  const canPickFolder =
    conversation.harness !== 'mock' &&
    (device?.kind === 'open-terminal' || device?.kind === 'local')
  const canShowFilesTab = Boolean(device && (filesAvailable || device.kind === 'open-terminal'))
  const canShowDiffTab = Boolean(device && (device.kind === 'open-terminal' || device.kind === 'local'))
  const canUseSideChat = Boolean(!conversation.ephemeral && !conversation.sharedWithMe && device)
  const sideChatEphemeralAllowed = orgGovernance?.allowEphemeralChats !== false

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
    ...mcpToolRows(orgMcps, enabledMcps ?? [], {
      remoteDevice: mcpRemoteDevice,
      opencode: conversation.harness === 'opencode',
    }),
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

  const cannotAttach = running || attaching || Boolean(conversation.archivedAt)
  const composerActions = [
    {
      label: attaching ? 'Attaching…' : 'Attach file…',
      disabled: cannotAttach || Boolean(conversation.ephemeral),
      onSelect: () => fileInputRef.current?.click(),
    },
    ...(conversation.ephemeral
      ? []
      : [
          {
            label: 'Capture screenshot',
            disabled: cannotAttach,
            onSelect: () => void handleCaptureScreen(),
          },
          {
            label: 'Use saved assistant…',
            disabled: running || Boolean(conversation.archivedAt),
            onSelect: () => void handleAssistantPickerOpenChange(true),
          },
        ]),
  ]

  function triggerMarkdownExport() {
    const anchor = document.createElement('a')
    anchor.href = conversationExportUrl(conversation.id)
    anchor.download = ''
    document.body.appendChild(anchor)
    anchor.click()
    document.body.removeChild(anchor)
  }

  const terminalSwitch =
    commandTerms.length > 0 ? (
      <span className="command-terminal-switch">
        {[{ id: null, name: 'Shell' }, ...commandTerms].map((term) => (
          <Button
            key={term.id ?? 'shell'}
            variant={activeTerm === term.id ? 'secondary' : 'ghost'}
            size="sm"
            aria-pressed={activeTerm === term.id}
            onClick={() => setActiveTerm(term.id)}
          >
            {term.name}
          </Button>
        ))}
      </span>
    ) : undefined

  const activeDeviceDotState = device
    ? deviceStatusDotState(device, deviceHealth[device.id])
    : 'idle'
  const composerReadiness = composerDeviceReadiness(
    device,
    device ? deviceHealth[device.id] : undefined,
    modelNote && !modelsLoading && !conversation.archivedAt ? modelNote.text : null,
  )
  const terminalIsActive = terminalActivated || commandTerms.length > 0
  const browserIsActive = browserActivated || Boolean(previewUrl)

  useEffect(() => {
    if (!workspaceOpen || !canShowDiffTab || !device) return
    if (device.kind === 'local' && !conversation.cwd?.trim()) return
    let cancelled = false
    getDeviceGitStatus(device.id, conversation.cwd)
      .then((res) => {
        if (!cancelled) setGitChangedCount(res.isRepo ? res.files.length : 0)
      })
      .catch(() => {
        /* keep previous count */
      })
    return () => {
      cancelled = true
    }
  }, [workspaceOpen, canShowDiffTab, device, conversation.cwd, filesRefreshKey])

  return (
    <div
      className={
        modelFocusId
          ? [
              'chat',
              'chat-model-focus',
              modelChatOpen ? 'chat-model-focus-chat' : '',
              !modelChatDesktopOpen ? 'chat-model-focus-chat-hidden' : '',
            ]
              .filter(Boolean)
              .join(' ')
          : 'chat'
      }
    >
      <header className="chat-topbar">
        <div className="chat-topbar-left">
          {onOpenSidebar && !popoutMode ? (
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
            <StatusDot state={activeDeviceDotState} size="sm" />
            <span className="chat-topbar-device">{device?.name ?? 'Unknown device'}</span>
            <span className="chat-topbar-sep" aria-hidden="true">/</span>
            <h1 className="chat-topbar-title">{conversation.title}</h1>
          </span>
          {deviceSandbox !== 'none' ? (
            <Tag tone="ok" className="chat-topbar-sandbox">
              <Icon name="shield" size={12} />
              <span>{deviceSandbox === 'read-only' ? 'Read-only' : 'Sandboxed'}</span>
            </Tag>
          ) : null}
          {running ? (
            <span className="chat-status" title="Agent run in progress">
              <StatusDot state="working" size="sm" label="Running" />
            </span>
          ) : null}
          {conversation.ephemeral ? <Tag tone="accent">Private</Tag> : null}
          {conversation.sharedWithMe ? <Tag tone="neutral">Shared</Tag> : null}
          {conversation.archivedAt ? <Tag tone="warn">Archived</Tag> : null}
          <ChatWorktree conversation={conversation} running={running} onCwdChanged={onCwdChanged} onError={setError} />
          {terminalAvailable && !conversation.sharedWithMe && !conversation.ephemeral ? (
            <ChatCommands
              conversation={conversation}
              project={projects.find((project) => project.id === conversation.projectId)}
              canPreview={browserAvailable}
              onRun={(command, input) => {
                setCommandTerms((terms) => [
                  ...terms.filter((term) => term.id !== command.id),
                  { id: command.id, name: command.name, run: Date.now(), input },
                ])
                setActiveTerm(command.id)
                openWorkspaceTab('terminal')
              }}
              onPreview={(url) => {
                setPreviewUrl(url)
                openWorkspaceTab('browser')
              }}
              onError={setError}
            />
          ) : null}
        </div>

        <div className="chat-topbar-right">
          {popoutMode && onExitPopout ? (
            <Button variant="secondary" size="sm" onClick={onExitPopout}>
              Open full workspace
            </Button>
          ) : null}

          {canUseSideChat ? (
            <Tooltip content="Open side chat scratchpad (private aside thread)" side="bottom">
              <button
                type="button"
                className={
                  workspaceOpen && workspaceTab === 'side-chat'
                    ? 'chat-topbar-btn active'
                    : 'chat-topbar-btn'
                }
                aria-label="Side chat"
                aria-pressed={workspaceOpen && workspaceTab === 'side-chat'}
                onClick={handleToggleSideChat}
              >
                <Icon name="message" size={16} />
                <span className="chat-topbar-label">Side chat</span>
              </button>
            </Tooltip>
          ) : null}

          <DropdownMenu
            align="end"
            side="bottom"
            ariaLabel="Conversation options"
            trigger={
              <button
                type="button"
                className="chat-topbar-btn"
                aria-label="Conversation options"
                title="Conversation options (context, folder, project, export)"
              >
                <Icon name="more-horizontal" size={18} />
              </button>
            }
          >
            {conversation.harness !== 'mock' ? (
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
            {!conversation.ephemeral && !popoutMode && onPopout ? (
              <DropdownMenuItem onSelect={onPopout}>
                Pop out window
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
                ? 'Hide workspace panel (⌘.)'
                : 'Open workspace panel — Changes, Terminal, Files, and more (⌘.)'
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
              <Icon name="panel-right" size={18} />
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
          <strong>Private chat</strong> · Not saved or searchable.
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

      {!conversation.sharedWithMe ? (
        <QuoteSelection
          onQuote={quoteReply}
          onAskSideChat={
            canUseSideChat && sideChatEphemeralAllowed ? handleAskInSideChat : undefined
          }
        />
      ) : null}

      <div
        className={
          workspaceOpen && workspaceExpanded
            ? 'chat-main workspace-expanded'
            : workspaceOpen
              ? 'chat-main sidepanel-open'
              : 'chat-main'
        }
        style={
          {
            '--chat-side-width': `${sidePane.width}px`,
            ...(modelFocusId ? { '--model3d-chat-width': `${model3dChatPane.width}px` } : {}),
          } as CSSProperties
        }
      >
      {modelFocusId ? (
        <Model3dWorkspace
          key={modelFocusId}
          artifactId={modelFocusId}
          refreshKey={filesRefreshKey + stored3dRefreshKey}
          currentUserId={currentUserId}
          chatOpen={modelChatOpen}
          desktopChatOpen={modelChatDesktopOpen}
          chatNeedsYou={Boolean(permission || computerApproval)}
          onToggleChat={() => setModelChatOpen((open) => !open)}
          onToggleDesktopChat={() => setModelChatDesktopOpen((open) => !open)}
          onClose={() => {
            setModelFocusId(null)
            setModelChatOpen(false)
            setModelChatDesktopOpen(true)
          }}
          onRebuilt={() => setStored3dRefreshKey((key) => key + 1)}
          onSelect={setModelSelection}
          onUnsaved={setModelUnsaved}
          onAsk={(text) => {
            setInput((draft) => (draft.trim() ? `${draft.trimEnd()}\n\n${text}` : text))
            setModelChatOpen(true)
            setModelChatDesktopOpen(true)
          }}
        />
      ) : null}
      {modelFocusId && modelChatDesktopOpen ? (
        <ResizeHandle
          label="Resize 3D studio chat panel"
          className="model3d-chat-resize-handle"
          handleProps={model3dChatPane.handleProps}
        />
      ) : null}
      <div className="chat-column">
      <div
        ref={scrollRef}
        className="chat-scroll"
        onScroll={(event) => syncFollowOutput(event.currentTarget)}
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
            messageIndex === messages.length - 1 ? 'message-latest' : '',
            message.id === highlightedId ? 'highlighted' : '',
            message.rewound ? 'rewound' : '',
            isHidden ? 'hidden-msg' : '',
          ]
            .filter(Boolean)
            .join(' ')
          const persistedSavedMemories = extractAutoSavedMemoriesFromEvent(message)
          const liveSavedMemories = autoSavedByMsgId[message.id] ?? []
          const savedMemoriesForMessage = [
            ...persistedSavedMemories,
            ...liveSavedMemories.filter(
              (item) => !persistedSavedMemories.some((existing) => existing.id === item.id),
            ),
          ].filter((item) => !undoneMemoryIds.has(item.id))
          const msgTime = formatMessageTime(message.createdAt)
          return (
          <Fragment key={message.id}>
            <article id={`message-${message.id}`} className={articleClass}>
              {message.role !== 'system' ? (
                <MessageAvatar role={message.role} initials={userInitials} />
              ) : null}
              <div className="msg-body">
                <div className="msg-head">
                  <span className="msg-role">{messageRoleLabel(message.role)}</span>
                  {msgTime ? <span className="msg-time">{msgTime}</span> : null}
                  {message.toolName && message.toolName !== 'switch_agent' ? <Tag tone="neutral">{message.toolName}</Tag> : null}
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
                </div>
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
                        Creates a new branch; earlier turns stay intact. Files changed by earlier replies are not restored.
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
                ) : message.role === 'assistant' && message.parts ? (
                  <ReplyTimeline
                    parts={message.parts}
                    renderText={(text, artifactOffset) =>
                      renderReplyText(text, message.id, artifactOffset)
                    }
                  />
                ) : (
                  <div className={message.role === 'assistant' ? 'msg-content msg-markdown' : 'msg-content'}>
                    {message.role === 'assistant' ? (
                      <MarkdownView
                        source={stripNextPromptsBlocks(stripMemoryFences(message.content))}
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
                {message.role === 'assistant' ? renderSources(message.parts) : null}
                {editingMessageId !== message.id &&
                (message.content.trim().length > 0 ||
                  canEditOrRegenerate ||
                  canToggleHidden ||
                  canBranch) ? (
                  <div className="chat-msg-actions">
                    {message.content.trim() ? (
                      <CopyButton
                        text={
                          message.role === 'assistant'
                            ? stripNextPromptsBlocks(stripMemoryFences(message.content))
                            : message.content
                        }
                        label={message.role === 'user' ? 'message' : 'reply'}
                      />
                    ) : null}
                    {message.role === 'assistant' &&
                    message.content.trim() &&
                    !conversation.sharedWithMe &&
                    !conversation.archivedAt ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        title="Quote the selected text, or the whole reply"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => {
                          const selected = selectedReply()
                          quoteReply(
                            selected?.messageId === message.id
                              ? selected.text
                              : stripNextPromptsBlocks(stripMemoryFences(message.content)),
                          )
                        }}
                      >
                        Quote
                      </Button>
                    ) : null}
                    {canEditOrRegenerate ? (
                      message.role === 'user' ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          title="Edit this message into a new branch"
                          disabled={editingBusy || branchSwitchingId !== null}
                          onClick={() => handleStartEditUserMessage(message)}
                        >
                          Edit
                        </Button>
                      ) : (
                        <Button
                          variant="ghost"
                          size="sm"
                          title="Regenerate this response"
                          onClick={() => void handleRegenerateAssistantMessage(messageIndex)}
                        >
                          Regenerate
                        </Button>
                      )
                    ) : null}
                    {canEditOrRegenerate || canToggleHidden || canBranch ? (
                      <DropdownMenu
                        align="end"
                        ariaLabel="More message actions"
                        trigger={
                          <Button variant="ghost" size="sm" iconOnly aria-label="More message actions">
                            ⋯
                          </Button>
                        }
                      >
                        {canBranch ? (
                          <DropdownMenuItem
                            disabled={forkBusy}
                            onSelect={() => void handleBranchFromMessage()}
                          >
                            Fork chat
                          </DropdownMenuItem>
                        ) : null}
                        {canEditOrRegenerate ? (
                          <DropdownMenuItem onSelect={() => openRememberDialog(message.content)}>
                            Remember
                          </DropdownMenuItem>
                        ) : null}
                        {canToggleHidden ? (
                          <DropdownMenuItem
                            disabled={hiddenBusyId === message.id}
                            onSelect={() => void handleToggleMessageHidden(message.id, isHidden)}
                          >
                            {isHidden ? 'Unhide' : 'Hide from agent and exports'}
                          </DropdownMenuItem>
                        ) : null}
                      </DropdownMenu>
                    ) : null}
                  </div>
                ) : null}
                {(() => {
                  const isLatestAssistant =
                    messageIndex === messages.length - 1 &&
                    message.role === 'assistant' &&
                    !message.rewound &&
                    !running &&
                    !conversation.sharedWithMe &&
                    !conversation.archivedAt &&
                    !conversation.ephemeral
                  if (!isLatestAssistant || dismissedSuggestionsForId === message.id) return null
                  const suggestions =
                    message.suggestedPrompts && message.suggestedPrompts.length > 0
                      ? message.suggestedPrompts
                      : liveSuggestedPrompts
                  if (suggestions.length === 0) return null
                  return (
                    <div
                      className="msg-suggested-prompts"
                      role="group"
                      aria-label="Suggested follow-up prompts"
                    >
                      <span className="msg-suggested-label">
                        <Icon name="sparkles" size={13} />
                        <span>Suggested next</span>
                      </span>
                      <div className="msg-suggested-list">
                        {suggestions.slice(0, 3).map((promptText) => (
                          <button
                            key={promptText}
                            type="button"
                            className="msg-suggested-chip"
                            onClick={() => handleSelectSuggestedPrompt(promptText, message.id)}
                          >
                            <span>{promptText}</span>
                            <Icon name="arrow-right" size={13} className="msg-suggested-arrow" />
                          </button>
                        ))}
                      </div>
                    </div>
                  )
                })()}
                {message.role === 'assistant' && savedMemoriesForMessage.length > 0 && ownsSavedChat ? (
                  <div className="msg-memory-saved" role="status">
                    <Icon name="sparkles" size={13} className="msg-memory-saved-icon" />
                    <span
                      className="msg-memory-saved-text"
                      title={savedMemoriesForMessage.map((item) => item.content).join(' · ')}
                    >
                      {savedMemoriesForMessage.length === 1
                        ? `Saved to memory: ${savedMemoriesForMessage[0]!.content}`
                        : `Saved ${savedMemoriesForMessage.length} items to memory`}
                    </span>
                    <button
                      type="button"
                      className="msg-memory-saved-action"
                      disabled={memoryActionBusyId !== null}
                      onClick={() => void handleUndoAutoSavedMemories(savedMemoriesForMessage)}
                    >
                      Undo
                    </button>
                    {onOpenMemorySettings ? (
                      <button
                        type="button"
                        className="msg-memory-saved-action"
                        onClick={onOpenMemorySettings}
                      >
                        Manage
                      </button>
                    ) : null}
                  </div>
                ) : null}
                {(changesUnder.get(message.id) ?? []).map((checkpoint) => (
                  <ReplyChangesCard
                    key={checkpoint.id}
                    checkpoint={checkpoint}
                    canAct={!conversation.sharedWithMe}
                    running={running}
                    onComment={canComment ? addDiffComment : undefined}
                    onUndone={() => {
                      void reloadCheckpoints()
                      setFilesRefreshKey((key) => key + 1)
                    }}
                  />
                ))}
                {memorySuggestions.has(message.id) ? (
                  <SectionCard
                    title="Remember this?"
                    ariaLabel="Remember this?"
                    description="Used in your future chats only if you save it."
                    layer="02"
                    className="msg-remember"
                  >
                    {memorySuggestions.get(message.id)!.map((memory) => (
                      <ListRow
                        key={memory.id}
                        trailing={
                          <ButtonGroup>
                            <Button
                              variant="primary"
                              size="sm"
                              aria-label={`Save: ${memory.content}`}
                              disabled={memoryActionBusyId !== null}
                              onClick={() => void handleApprovePendingMemory(memory)}
                            >
                              Save
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              aria-label={`No, do not remember: ${memory.content}`}
                              disabled={memoryActionBusyId !== null}
                              onClick={() => void handleDismissPendingMemory(memory)}
                            >
                              No
                            </Button>
                          </ButtonGroup>
                        }
                      >
                        {memory.content}
                      </ListRow>
                    ))}
                  </SectionCard>
                ) : null}
                {message.toolName === 'interrupted' &&
                messageIndex === messages.length - 1 &&
                !running &&
                !conversation.sharedWithMe &&
                !conversation.archivedAt ? (
                  <ButtonGroup>
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() =>
                        void submitPromptText(
                          'Continue where you left off. Check what already happened before repeating anything that changes files or systems.',
                          [],
                          { continueInterrupted: true },
                        )
                      }
                    >
                      Continue
                    </Button>
                  </ButtonGroup>
                ) : null}
              </div>
            </article>
            {(checkpointsAfter.get(message.id) ?? []).map(renderCheckpoint)}
          </Fragment>
          )
        })}

        {trailingCheckpoints.map(renderCheckpoint)}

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

        {liveParts.length > 0 ? (
          <article className="message assistant streaming">
            <MessageAvatar role="assistant" />
            <div className="msg-body">
              <div className="msg-head">
                <span className="msg-role">MoreHelm</span>
              </div>
              <ReplyTimeline
                parts={liveParts}
                live={permission || computerApproval || questions.length > 0 ? 'waiting' : 'running'}
                renderText={(text, artifactOffset) =>
                  renderReplyText(text, 'streaming', artifactOffset)
                }
              />
              {renderSources(liveParts)}
            </div>
          </article>
        ) : null}

        {questions.map((request) => (
          <QuestionCard
            key={request.id}
            conversationId={conversation.id}
            request={request}
            canAnswer={!conversation.sharedWithMe}
          />
        ))}

        {permission ? (
          <div className="permission" ref={permissionCardRef}>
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
                    title="Accept (Cmd/Ctrl+Enter)"
                    onClick={() => void handleDiffDecision('accept')}
                  >
                    Accept
                  </button>
                  <button
                    type="button"
                    className="danger"
                    title="Reject (Cmd/Ctrl+Backspace)"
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
                ? 'Allowing covers clicking, filling non-password fields, and scrolling on tabs you approved in the MoreHelm Chrome extension for the rest of this run. Switching My Chrome off below stops it immediately. Denying keeps tab reading and screenshots working. If nobody answers by '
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

        {stored3dItems.map((item) => (
          <Model3dCard key={item.id} summary={item} onOpen={() => openModel(item.id)} />
        ))}

        {usage ? <RunStatsBadge usage={usage} /> : null}

        {error ? (() => {
          const classified = classifyActionableError(error, {
            deviceName: device?.name,
            harness: conversation.harness,
            model: model ?? undefined,
            canManageProviders,
            canManageRemoteAccess,
          })
          const hasActions = Boolean(classified.primaryAction || classified.secondaryAction)
          return (
            <Banner
              tone={classified.tone}
              role="alert"
              className="chat-error-recovery"
              action={
                hasActions ? (
                  <ButtonGroup>
                    {classified.primaryAction ? (
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={() => void handleErrorRecoveryAction(classified.primaryAction!.kind)}
                      >
                        {classified.primaryAction.label}
                      </Button>
                    ) : null}
                    {classified.secondaryAction ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => void handleErrorRecoveryAction(classified.secondaryAction!.kind)}
                      >
                        {classified.secondaryAction.label}
                      </Button>
                    ) : null}
                  </ButtonGroup>
                ) : undefined
              }
            >
              <div className="chat-error-recovery-title">{classified.title}</div>
              <p className="chat-error-recovery-detail">{classified.detail}</p>
              {classified.technicalDetails ? (
                <details className="disclosure chat-error-details">
                  <summary>Technical details</summary>
                  <pre className="chat-error-details-pre">{classified.technicalDetails}</pre>
                </details>
              ) : null}
            </Banner>
          )
        })() : null}

        <div ref={bottomRef} />
        </div>
      </div>
      {shouldShowJumpToLatest({
        following: followingOutput,
        hasMessages: messages.length > 0 || liveParts.length > 0,
        running,
        needsApproval: Boolean(permission || computerApproval),
      }) ? (
        <div className="chat-jump">
          <Button
            variant={permission || computerApproval ? 'primary' : 'secondary'}
            size="sm"
            aria-label={permission || computerApproval ? 'Jump to approval prompt below' : 'Jump to latest message'}
            onClick={() => {
              setFollowOutput(true)
              if (!scrollPaneToBottom(scrollRef.current, true)) bottomRef.current?.scrollIntoView({ block: 'end' })
            }}
          >
            <Icon name="chevron-down" size={14} />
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
      <QueuedPromptsTray
        items={queuedPrompts}
        running={running}
        readOnly={Boolean(conversation.sharedWithMe)}
        busyId={queueBusyId}
        deviceName={device?.name}
        onSteer={(item) => void handleSendQueued(item)}
        onReorder={(item, dir) => void handleReorderQueued(item, dir)}
        onEdit={(item) => void handleEditQueued(item)}
        onCancel={(item) => void handleCancelQueued(item)}
      />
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
        {pendingAttachments.length > 0 ||
        diffComments.length > 0 ||
        activeProjectName ||
        computerUse ||
        browserBridge ||
        responseStyle !== 'normal' ? (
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
            {responseStyle !== 'normal' ? (
              <span className="pending-attachment">
                {responseStyle === 'concise' ? 'Concise replies' : 'Detailed replies'}
                <button
                  type="button"
                  className="ghost small"
                  aria-label="Back to normal replies"
                  onClick={() => setResponseStyle('normal')}
                >
                  ×
                </button>
              </span>
            ) : null}
            {diffComments.map((comment) => (
              <span key={comment.id} className="pending-attachment" title={comment.text}>
                <span className="diff-comment-chip">
                  {comment.file.split('/').at(-1)}, {comment.lines}: {comment.text}
                </span>
                <button
                  type="button"
                  className="ghost small"
                  aria-label={`Remove comment on ${comment.file}, ${comment.lines}`}
                  onClick={() => setDiffComments((current) => current.filter((c) => c.id !== comment.id))}
                >
                  ×
                </button>
              </span>
            ))}
            {pendingAttachments.map((attachment) => (
              <span key={attachment.id} className="pending-attachment">
                {isPastedText(attachment.filename) ? 'Pasted text' : attachment.filename} ·{' '}
                {formatAttachmentSize(attachment.sizeBytes)}
                {isPastedText(attachment.filename) ? (
                  <button type="button" className="ghost small" onClick={() => void handleShowAsText(attachment)}>
                    Show as text
                  </button>
                ) : null}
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
        {attachError ? <div className="error">{attachError}</div> : null}
        {contextWarning ? <Banner tone="warn">{contextWarning}</Banner> : null}
        {modelNote && !modelsLoading && !conversation.archivedAt ? (
          <Banner tone="warn">{modelNote.text}</Banner>
        ) : null}
        {device && deviceSandbox === 'none' && orgGovernance?.requireSandboxedDevices ? (
          <Banner tone="warn">
            Your workspace does not allow chats on computers marked Whole computer. This chat cannot
            run until agents on {device.name} are limited to one folder in Devices.
          </Banner>
        ) : null}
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

        {modelSelection ? (
          <div className="document-selection-bar" role="status">
            <span className="muted small">Your message is about</span>
            <Tag tone="accent">{modelSelection.part}</Tag>
            <Button variant="ghost" size="sm" style={{ marginLeft: 'auto' }} onClick={() => setModelSelection(null)}>
              Remove
            </Button>
          </div>
        ) : null}

        <textarea
          ref={composerRef}
          className="composer-textarea"
          aria-label="Message"
          placeholder={
            conversation.archivedAt
              ? 'Restore this conversation to send new messages'
              : planMode
                ? 'Plan with the agent… (read-only)'
                : running && !conversation.ephemeral
                  ? 'Queue a follow-up…'
                  : 'Ask anything…'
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

        {modeState?.note ? <p className="muted small composer-hint">{modeState.note}</p> : null}

        <div className="composer-bar">
          <div className="composer-bar-left">
            <ComposerControls
              disabled={Boolean(conversation.archivedAt)}
              running={running}
              readiness={composerReadiness}
              actions={composerActions}
              webSearchAvailable={webSearchConfigured}
              webSearchEnabled={webSearchConfigured && !planMode}
              onToggleWebSearch={webSearchConfigured ? undefined : () => {}}
              deepResearchAvailable={Boolean(onOpenResearch) && !conversation.ephemeral}
              onOpenDeepResearch={onOpenResearch}
              computerUseAvailable={
                conversation.harness !== 'mock' &&
                device?.kind === 'open-terminal' &&
                !conversation.ephemeral
              }
              computerUseEnabled={computerUse}
              computerUseBusy={computerUseBusy}
              onToggleComputerUse={handleComputerUseChange}
              browserBridgeAvailable={
                conversation.harness !== 'mock' &&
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
                  ? 'Plan mode is on. MCP servers and app changes are paused.'
                  : undefined
              }
              onToggleConnector={(id) => handleToggleComposerConnector(id)}
              skills={skills}
              voice={{
                enabled: voiceModeEnabled,
                available: voiceModeAvailable,
                onToggle: () => setVoiceModeEnabled((on) => !on),
              }}
              responseStyle={conversation.ephemeral ? undefined : responseStyle}
              onResponseStyleChange={setResponseStyle}
            />
            <ComposerSetup
              disabled={Boolean(conversation.archivedAt)}
              where={{
                name: device?.name ?? 'Unknown device',
                status: composerReadiness.state,
                sandbox: deviceSandbox,
                computers: runnableForkDevices.map((candidate) => ({
                  id: candidate.id,
                  name: candidate.name,
                  status: deviceStatusDotState(candidate, deviceHealth[candidate.id]),
                  current: candidate.id === conversation.deviceId,
                  hint: candidate.id === conversation.deviceId ? 'This chat' : 'New chat',
                })),
                note: 'A chat stays on one device. Choosing another starts a new chat there.',
                onPick: (id) => onStartNewChatOnDevice?.(id),
                folder: cwd.trim(),
                onPickFolder:
                  canPickFolder && device && !conversation.ephemeral && !cwdBusy && !running
                    ? () => setFolderPickerOpen(true)
                    : undefined,
                actions: onOpenDevices ? [{ label: 'Manage devices…', onSelect: onOpenDevices }] : [],
              }}
              model={
                conversation.harness !== 'mock'
                  ? {
                      agent:
                        ownAgents.length > 0 || isOwnerAgent(conversation.harness)
                          ? {
                              value: conversation.harness,
                              choose:
                                ownAgents.length > 0
                                  ? {
                                      options: ['opencode', ...ownAgents],
                                      onChange: (next) => void handleAgentChange(next),
                                      note: 'Changing it hands the new agent the earlier messages of this chat.',
                                    }
                                  : undefined,
                            }
                          : undefined,
                      plan: planUsage,
                      providers,
                      loading: modelsLoading,
                      value: model,
                      disabled: modelBusy || running || modelsLoading,
                      onChange: (id) => void handleModelChange(id ?? ''),
                      effort: conversation.ephemeral
                        ? undefined
                        : { value: effort, onChange: setEffort },
                    }
                  : undefined
              }
              mode={
                modeState
                  ? {
                      state: modeState,
                      sandbox: deviceSandbox,
                      computerName: device?.name ?? 'This computer',
                      disabled: modeBusy || running,
                      onChange: (settings) => void handleModeChange(settings),
                    }
                  : undefined
              }
            />
          </div>

          <div className="composer-bar-right">
            {conversation.harness !== 'mock' ? (
              <ContextCircle
                conversationId={conversation.id}
                meter={meter}
                recordedAt={liveContext ? null : (lastContext?.recordedAt ?? null)}
                running={running}
                onOpenInspector={conversation.ephemeral ? undefined : () => setInspectorOpen(true)}
              />
            ) : null}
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
            ) : null}
            {!running || (!conversation.ephemeral && (input.trim() || pendingAttachments.length > 0 || diffComments.length > 0)) ? (
              <button
                type="submit"
                className="composer-send-btn primary"
                aria-label={running ? 'Queue message' : 'Send'}
                title={running ? 'Queue behind this reply' : 'Send message'}
                disabled={
                  stopGuardActive ||
                  Boolean(conversation.archivedAt) ||
                  (!input.trim() && pendingAttachments.length === 0 && diffComments.length === 0)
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
            ) : null}
          </div>
        </div>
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

      {/* Full screen already shows the model, so the panel does not draw it a second time. */}
      {workspaceOpen && !(modelFocusId && workspaceTab === 'artifacts') ? (
        <aside
          className="workspace-sidepanel"
          aria-label="Workspace panel"
        >
          <div className="workspace-sidepanel-head">
            <div className="workspace-sidepanel-nav">
              <div className="workspace-sidepanel-tabs" role="tablist" aria-label="Workspace tools">
                {canShowDiffTab ? (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={workspaceTab === 'diff'}
                    className={workspaceTab === 'diff' ? 'workspace-tab active' : 'workspace-tab'}
                    onClick={() => openWorkspaceTab('diff')}
                  >
                    <Icon name="diff" size={14} />
                    <span>Changes</span>
                    {gitChangedCount > 0 ? (
                      <span className="workspace-tab-count">{gitChangedCount}</span>
                    ) : null}
                  </button>
                ) : null}
                {terminalAvailable && device ? (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={workspaceTab === 'terminal'}
                    className={workspaceTab === 'terminal' ? 'workspace-tab active' : 'workspace-tab'}
                    onClick={() => openWorkspaceTab('terminal')}
                  >
                    <Icon name="terminal" size={14} />
                    <span>Terminal</span>
                    {terminalIsActive ? <StatusDot state="ready" size="sm" /> : null}
                  </button>
                ) : null}
                {canShowFilesTab ? (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={workspaceTab === 'files'}
                    className={workspaceTab === 'files' ? 'workspace-tab active' : 'workspace-tab'}
                    onClick={() => openWorkspaceTab('files')}
                  >
                    <Icon name="file-text" size={14} />
                    <span>Files</span>
                  </button>
                ) : null}
                {browserAvailable && device ? (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={workspaceTab === 'browser'}
                    className={workspaceTab === 'browser' ? 'workspace-tab active' : 'workspace-tab'}
                    onClick={() => openWorkspaceTab('browser')}
                  >
                    <Icon name="globe" size={14} />
                    <span>Browser</span>
                    {browserIsActive ? <StatusDot state="ready" size="sm" /> : null}
                  </button>
                ) : null}
              </div>
              <DropdownMenu
                align="end"
                side="bottom"
                ariaLabel="More workspace views"
                trigger={
                  <button
                    type="button"
                    className={
                      isWorkspaceMoreTab(workspaceTab)
                        ? 'workspace-tab workspace-more-trigger active'
                        : 'workspace-tab workspace-more-trigger'
                    }
                    aria-label={
                      isWorkspaceMoreTab(workspaceTab)
                        ? `More workspace views (${workspaceMoreLabel(workspaceTab, totalArtifactsCount)} active)`
                        : 'More workspace views'
                    }
                  >
                    <span>{workspaceMoreLabel(workspaceTab, totalArtifactsCount)}</span>
                    {sideChatMounted && workspaceTab !== 'side-chat' ? (
                      <StatusDot state="ready" size="sm" />
                    ) : null}
                    <span className="workspace-more-caret" aria-hidden="true">
                      ▾
                    </span>
                  </button>
                }
              >
                <DropdownMenuItem
                  className={workspaceTab === 'overview' ? 'workspace-more-item active' : 'workspace-more-item'}
                  onSelect={() => openWorkspaceTab('overview')}
                >
                  <span className="workspace-more-item-lead">
                    <Icon name="sliders" size={14} />
                    <span>Overview</span>
                  </span>
                  {workspaceTab === 'overview' ? (
                    <span className="workspace-more-check" aria-hidden="true">
                      ✓
                    </span>
                  ) : null}
                </DropdownMenuItem>
                {canUseSideChat ? (
                  <DropdownMenuItem
                    className={workspaceTab === 'side-chat' ? 'workspace-more-item active' : 'workspace-more-item'}
                    onSelect={() => openWorkspaceTab('side-chat')}
                  >
                    <span className="workspace-more-item-lead">
                      <Icon name="message" size={14} />
                      <span>Side chat</span>
                      {sideChatMounted ? <StatusDot state="ready" size="sm" /> : null}
                    </span>
                    {workspaceTab === 'side-chat' ? (
                      <span className="workspace-more-check" aria-hidden="true">
                        ✓
                      </span>
                    ) : null}
                  </DropdownMenuItem>
                ) : null}
                {desktopAvailable && device ? (
                  <DropdownMenuItem
                    className={workspaceTab === 'desktop' ? 'workspace-more-item active' : 'workspace-more-item'}
                    onSelect={() => openWorkspaceTab('desktop')}
                  >
                    <span className="workspace-more-item-lead">
                      <Icon name="laptop" size={14} />
                      <span>Desktop</span>
                    </span>
                    {workspaceTab === 'desktop' ? (
                      <span className="workspace-more-check" aria-hidden="true">
                        ✓
                      </span>
                    ) : null}
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem
                  className={workspaceTab === 'artifacts' ? 'workspace-more-item active' : 'workspace-more-item'}
                  onSelect={() => openWorkspaceTab('artifacts')}
                >
                  <span className="workspace-more-item-lead">
                    <Icon name="layers" size={14} />
                    <span>
                      Artifacts{totalArtifactsCount > 0 ? ` (${totalArtifactsCount})` : ''}
                    </span>
                  </span>
                  {workspaceTab === 'artifacts' ? (
                    <span className="workspace-more-check" aria-hidden="true">
                      ✓
                    </span>
                  ) : null}
                </DropdownMenuItem>
              </DropdownMenu>
            </div>
            <div className="workspace-sidepanel-controls">
              {workspaceTab === 'diff' || workspaceTab === 'files' ? (
                <Tooltip content="Refresh" side="bottom">
                  <button
                    type="button"
                    className="chat-topbar-btn"
                    aria-label="Refresh workspace view"
                    onClick={() => setFilesRefreshKey((key) => key + 1)}
                  >
                    <Icon name="refresh" size={15} />
                  </button>
                </Tooltip>
              ) : null}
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
                  <Icon name={workspaceExpanded ? 'panel-right' : 'external-link'} size={15} />
                </button>
              </Tooltip>
              <button
                type="button"
                className="chat-topbar-btn"
                aria-label="Close workspace panel"
                title="Close workspace panel"
                onClick={handleCloseWorkspacePanel}
              >
                <Icon name="x" size={15} />
              </button>
            </div>
          </div>

          <div className="workspace-sidepanel-body">
            {sideChatMounted && canUseSideChat ? (
              <div className="side-chat-slot" hidden={workspaceTab !== 'side-chat'}>
                <SideChatPane
                  key={`side-chat-${conversation.id}`}
                  conversation={conversation}
                  device={device}
                  ephemeralAllowed={sideChatEphemeralAllowed}
                  onInsertIntoComposer={handleInsertFromSideChat}
                  onClose={handleCloseSideChat}
                  embedded
                  pendingQuote={pendingSideChatQuote}
                  onPendingQuoteConsumed={() => setPendingSideChatQuote(null)}
                />
              </div>
            ) : null}
            {device && terminalAvailable
              ? commandTerms.map((term) => (
                  <div
                    key={`${term.id}-${term.run}`}
                    className="command-terminal"
                    hidden={workspaceTab !== 'terminal' || activeTerm !== term.id}
                  >
                    <TerminalPanel
                      device={device}
                      tabs={terminalSwitch}
                      takeInput={() => {
                        const line = term.input
                        term.input = ''
                        return line
                      }}
                      onClose={() => setWorkspaceOpen(false)}
                    />
                  </div>
                ))
              : null}
            {workspaceTab === 'overview' ? (
              <div className="workspace-overview">
                {conversation.harness !== 'mock' ? (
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
              activeTerm === null ? (
                <TerminalPanel device={device} tabs={terminalSwitch} onClose={() => setWorkspaceOpen(false)} />
              ) : null
            ) : workspaceTab === 'files' && device && canShowFilesTab ? (
              workspaceExpanded ? (
                <FilesPanel device={device} onClose={() => setWorkspaceOpen(false)} />
              ) : (
                <ConversationFiles
                  device={device}
                  rootPath={conversation.cwd}
                  refreshKey={filesRefreshKey}
                  onClose={() => setWorkspaceOpen(false)}
                  embedded
                />
              )
            ) : workspaceTab === 'diff' && device && canShowDiffTab ? (
              <GitDiffPane
                device={device}
                conversationId={canComment && !conversation.ephemeral ? conversation.id : undefined}
                rootPath={conversation.cwd}
                refreshKey={filesRefreshKey}
                onClose={() => setWorkspaceOpen(false)}
                onComment={canComment ? addDiffComment : undefined}
                embedded
                onChangedCountChange={setGitChangedCount}
                onOpenDevices={onOpenDevices}
              />
            ) : workspaceTab === 'browser' && device && browserAvailable ? (
              <BrowserPanel
                key={`browser-${conversation.id}-${device.id}-${previewUrl}`}
                device={device}
                conversationId={conversation.ephemeral ? undefined : conversation.id}
                initialUrl={previewUrl}
                onClose={() => setWorkspaceOpen(false)}
              />
            ) : workspaceTab === 'desktop' && device && desktopAvailable ? (
              <DesktopPanel
                key={`desktop-${device.id}`}
                device={device}
                onClose={() => setWorkspaceOpen(false)}
              />
            ) : workspaceTab === 'side-chat' ? null : (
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
                onAskAgent={(prompt) => {
                  setInput((draft) => (draft.trim() ? `${draft.trimEnd()}\n\n${prompt}` : prompt))
                  requestAnimationFrame(() => composerRef.current?.focus())
                }}
                onClose={handleCloseWorkspacePanel}
                onOpenFullScreen={openModel}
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
        title="Save to memory"
        description="Remember a concise preference or fact across future conversations. Only you can view or edit your memories."
        ariaLabel="Save to memory"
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
  const unfinished = !checkpoint.finishedAt
  const timeShort = formatMessageTime(checkpoint.createdAt)
  const fileSummary = unfinished
    ? 'Incomplete'
    : total === 0
      ? 'No file changes'
      : [
          summary.modified > 0 ? `${summary.modified} edited` : null,
          summary.created > 0 ? `${summary.created} created` : null,
          summary.deleted > 0 ? `${summary.deleted} deleted` : null,
          summary.uncheckpointed > 0 ? `${summary.uncheckpointed} uncaptured` : null,
        ]
          .filter(Boolean)
          .join(' · ')

  return (
    <div className={total === 0 && !confirming ? 'checkpoint-entry checkpoint-slim' : 'checkpoint-entry'}>
      <div className="checkpoint-head">
        <span className="checkpoint-lead">
          <Icon name="git-branch" size={13} className="checkpoint-icon" />
          <span className="checkpoint-title">Checkpoint</span>
          {timeShort ? <span className="muted small checkpoint-time">{timeShort}</span> : null}
          <span className="muted small checkpoint-sep" aria-hidden="true">·</span>
          <span className="muted small">{fileSummary}</span>
        </span>
        {unfinished ? (
          <Tag
            tone="warn"
            title="This checkpoint's run has not finished, so no file changes have been captured for it yet"
          >
            Incomplete
          </Tag>
        ) : null}
        {checkpoint.rewoundAt ? (
          <Tag tone="neutral" title="The conversation was rewound to this checkpoint">
            Rewound
          </Tag>
        ) : null}
        <span className="spacer" />
        {confirming ? (
          <span className="checkpoint-confirm-group">
            <span className="muted small">Undo this and later file changes?</span>
            <Button variant="danger" size="sm" disabled={busy} onClick={onConfirm}>
              {busy ? 'Rewinding…' : 'Confirm rewind'}
            </Button>
            <Button variant="ghost" size="sm" disabled={busy} onClick={onCancel}>
              Cancel
            </Button>
          </span>
        ) : (
          <Button
            variant="ghost"
            size="sm"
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
            <Icon name="rewind" size={13} />
            <span>Rewind</span>
          </Button>
        )}
      </div>
      {checkpoint.files.length > 0 ? (
        <details className="checkpoint-files">
          <summary>Files ({checkpoint.files.length})</summary>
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
