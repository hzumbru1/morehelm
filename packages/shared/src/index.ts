import type { RichArtifactKind } from './artifacts.js'
import type { McpUserConfigField } from './mcp-import.js'
import type { MessagePart } from './message-parts.js'

export * from './text.js'
export * from './artifacts.js'
export * from './model3d-make.js'
export * from './sheets.js'
export * from './xlsx-core.js'
export * from './prompts.js'
export * from './model-facts.js'
export * from './mcp-catalog.js'
export * from './provider-presets.js'
export * from './google-ai-plan.js'
import type { ProviderModel } from './model-facts.js'

export type Role = 'owner' | 'admin' | 'member'
export type DeviceKind = 'local' | 'open-terminal'
export type DeviceAccessLevel = 'read' | 'full'
export type DeviceSandboxMode = 'none' | 'read-only' | 'workspace'
export type DeviceSandboxBackend = 'auto' | 'container' | 'os-native'
export type DeviceSandboxNetwork = 'none' | 'allowlist' | 'full'
/** `auto_edits` accepts file edits in the chat's folder and asks for the rest. */
export type ConversationApprovalMode = 'ask' | 'auto_edits' | 'auto_sandbox' | 'auto_all'
export interface DeviceSandboxPolicy {
  mode: DeviceSandboxMode
  backend: DeviceSandboxBackend
  network: DeviceSandboxNetwork
  workspaceRoot?: string
}
export type DeviceGrantEndReason =
  | 'revoked'
  | 'expired'
  | 'downgraded'
  | 'offboarded'
  | 'device_deleted'
  | 'device_disconnected'
export type DeviceGrantRequestStatus = 'pending' | 'approved' | 'denied' | 'cancelled'
export type HarnessId = 'mock' | 'opencode' | OwnerAgentId

/**
 * Agents that run on the sign-in of the computer's owner, through that computer's
 * own CLI. Nobody else who uses the computer may run them.
 */
export type OwnerAgentId = 'claude' | 'codex' | 'gemini'

export interface OwnerAgentMeta {
  name: string
  provider: string
  signIn: string
  installHint: string
}

export const OWNER_AGENTS: Record<OwnerAgentId, OwnerAgentMeta> = {
  claude: {
    name: 'Claude',
    provider: 'acp-claude',
    signIn: 'claude',
    installHint: 'npm install -g @anthropic-ai/claude-code',
  },
  codex: {
    name: 'Codex',
    provider: 'acp-codex',
    signIn: 'codex login',
    installHint: 'npm install -g @openai/codex',
  },
  gemini: {
    name: 'Gemini',
    provider: 'acp-gemini',
    signIn: 'gemini',
    installHint: 'npm install -g @google/gemini-cli',
  },
}

/** Rich subscription/agent status returned by `GET /api/devices/:deviceId/agents?includeAll=1`. */
export interface DeviceAgentStatus {
  id: OwnerAgentId
  harness: OwnerAgentId
  name: string
  provider: string
  configured: boolean
  available: boolean
  signedIn: boolean
  modelsCount: number
  models?: Array<{ id: string; name: string }>
  signInCommand: string
  installHint: string
  error?: string
}

/** One limit window of a Claude or ChatGPT plan, as its own adapter reports it. */
export interface PlanMeter {
  label: string
  usedPercent: number
  resetsAt?: string
}

export type PlanUsageSource = 'stream' | 'probe'

export interface PlanUsage {
  meters: PlanMeter[]
  /** When the usage meters were reported (ISO-8601). */
  at: string
  /** When an explicit refresh/probe last succeeded (ISO-8601), preserved across streamed ticks. */
  probedAt?: string
  /** Whether the latest meter payload came from a live stream tick or an explicit probe. */
  source?: PlanUsageSource
}

export function isOwnerAgent(harness: string): harness is OwnerAgentId {
  return Object.hasOwn(OWNER_AGENTS, harness)
}

export interface User { id: string; email: string; name: string }
export interface Org { id: string; name: string; slug: string }

/** One signed-in session of the current user, as listed in Account. */
export interface UserSession {
  /** Opaque session identifier (the stored token hash, never the token). */
  id: string
  createdAt: string
  expiresAt: string
  /** True for the session making the request. */
  current: boolean
}
export type AccountSurfaceMode = 'dark' | 'oled' | 'light'

export interface AccountAppearance {
  themeMode: AccountSurfaceMode | null
  accentColor: string | null
}

export interface SessionUser {
  user: User
  org: Org
  role: Role
  /**
   * True when `user` holds the deployment-wide instance-admin seat
   * (`instance_admins` row) — a server role independent of the org `role`.
   * Only instance admins may read/change the Settings → Instance surface.
   */
  instanceAdmin: boolean
  /**
   * True when the legacy Docker / OpenChamber Workspaces panel should appear
   * in the sidebar (`MOREHELM_ENABLE_WORKSPACES=1` or the org already has
   * registered workspace rows). Omitted when false.
   */
  workspacesEnabled?: boolean
  /** Account-synced color and surface mode preferences across devices. */
  appearance?: AccountAppearance
}

import type { DeviceTunnelTelemetry } from './tunnel-telemetry.js'
export interface Device {
  id: string
  orgId: string
  /**
   * The user who registered the device (schema v25). Devices are isolated
   * per user: only the owner can use or edit a device; org owners/admins
   * may disconnect another user's device but never use it. Absent only on
   * legacy payloads produced before ownership existed.
   */
  ownerUserId?: string
  /**
   * When the device was severed by an admin disconnect (or its owner),
   * as an ISO timestamp. While set, the hub refuses all traffic to the
   * device until its owner reconnects it. Absent means connected.
   */
  disconnectedAt?: string
  /** Set when a reusable enrollment key added this computer. */
  enrollmentKeyId?: string
  name: string
  kind: DeviceKind
  status: 'online' | 'offline' | 'unknown'
  capabilities: { terminal: boolean; files: boolean; browser: boolean; desktop: boolean; harnesses: HarnessId[] }
  config?: { baseUrl?: string }
  hasToken?: boolean
  /** Device connection transport (`direct` HTTP/Tailscale or outbound `tunnel`). */
  transport?: 'direct' | 'tunnel'
  /** Live outbound tunnel connectivity when `transport === 'tunnel'`. */
  tunnelConnected?: boolean
  /** Detailed outbound tunnel telemetry when `transport === 'tunnel'`. */
  tunnelTelemetry?: DeviceTunnelTelemetry
  /** Access level when this device is shared with the current user via a grant. */
  accessLevel?: DeviceAccessLevel
  /** Active grant id when accessed via a delegated grant. */
  grantId?: string
  /** ISO expiry timestamp of the active grant when shared with the current user. */
  grantExpiresAt?: string
  /** Display name of the device owner (for shared-with-me / admin views). */
  ownerName?: string
  /** Whether non-admin org members may request access to this device. */
  requestable?: boolean
  /** Execution sandbox policy enforced for this device (schema v56). */
  sandbox?: DeviceSandboxPolicy
  createdAt: string
}

/** One delegated access grant on a device (schema v44). */
export interface DeviceGrant {
  id: string
  orgId: string
  deviceId: string
  granteeUserId: string
  granteeName?: string
  granteeEmail?: string
  grantedByUserId: string
  grantedByName?: string
  level: DeviceAccessLevel
  reason: string
  expiresAt: string
  createdAt: string
  updatedAt: string
  endedAt: string | null
  endReason: DeviceGrantEndReason | null
  endedByUserId: string | null
}

/** One request for access to a device (schema v44). */
export interface DeviceGrantRequest {
  id: string
  orgId: string
  deviceId: string
  deviceName?: string
  requesterUserId: string
  requesterName?: string
  requesterEmail?: string
  requestedLevel: DeviceAccessLevel
  reason: string
  requestedDurationHours: number
  status: DeviceGrantRequestStatus
  createdAt: string
  resolvedAt: string | null
  resolvedByUserId: string | null
  grantId: string | null
}

/** Metadata-only disclosure of credentials/MCPs delivered to a device (never secrets). */
export interface DeviceSharingDisclosure {
  deviceId: string
  deliveredMcpServers: string[]
  deliveredProviders: string[]
  localProviders: string[]
  counts: {
    mcpServers: number
    providers: number
    localProviders: number
  }
}

/** Owner's sharing overview across devices they own. */
export interface DeviceSharingOverview {
  devices: Array<{
    device: Device
    requestable: boolean
    activeGrants: DeviceGrant[]
    pendingRequests: DeviceGrantRequest[]
  }>
}

/** One activity/audit row for a device's Activity tab. */
export interface DeviceActivityEntry {
  id: string
  actorUserId: string | null
  actorEmail: string | null
  actorName: string | null
  action: string
  metadata: Record<string, unknown> | null
  ip: string | null
  createdAt: string
}

export interface Conversation {
  id: string
  orgId: string
  userId: string
  deviceId: string
  harness: HarnessId
  /**
   * Selected model for the conversation's agent sessions, as the ACP model
   * config-option value (`<provider>/<model>`, e.g.
   * `anthropic/claude-sonnet-4-5`). Absent means the device's default model.
   */
  model?: string
  /**
   * Working directory for the conversation's agent sessions, as an
   * absolute path on the device (or on the hub for a local device).
   * Conversations created without an explicit directory store the
   * device's default workspace folder here; absent means the legacy
   * default (the device user's home, or the hub's working directory
   * for a local device) — only pre-default conversations and
   * mock-harness conversations have no stored directory.
   */
  cwd?: string
  /**
   * Plan mode: when true the agent plans only (research + propose a plan)
   * and must not edit files or run terminal commands. Applied at run start
   * through the agent's ACP `mode` config option (`plan`), with a
   * server-side guard as a backstop (see docs/cowork-ux.md).
   */
  planMode?: boolean
  /**
   * Computer use: when true on an `open-terminal` device,
   * the hub attaches its run-scoped desktop MCP tools (screenshot, click,
   * type, key, scroll) to the agent session so the agent can operate GUI
   * apps on the user's device while the Desktop pane shows the session.
   */
  computerUse?: boolean
  /**
   * Chrome browser bridge ("My Chrome"): when true, the hub attaches the
   * run-scoped `morehelm-chrome` MCP server to the agent session so it can
   * inspect (and, with live chat approval, act on) tabs the user explicitly
   * approved in the MoreHelm Chrome extension.
   */
  browserBridge?: boolean
  /**
   * Optional explicit list of enabled org MCP server names for this
   * conversation. Absent means inherit all enabled org MCPs;
   * an empty array disables org MCP injection for this chat.
   */
  enabledMcpServers?: string[]
  /** Per-conversation opted-in hub connector keys (`activepieces`, `oauth:<appId>`). */
  enabledConnectors?: string[]
  /**
   * Project the conversation belongs to (see docs/projects.md). Absent
   * means the conversation is ungrouped and behaves exactly as before.
   */
  projectId?: string
  /**
   * When the conversation was pinned/starred by its creator (ISO timestamp),
   * or null when unpinned. Pinned conversations sort ahead of unpinned ones
   * so the sidebar can group Starred chats cleanly.
   */
  pinnedAt?: string | null
  /**
   * When the conversation was archived (ISO timestamp), or absent while
   * it is active. Archived conversations are hidden from the default
   * list and refuse new prompts until restored.
   */
  archivedAt?: string
  /**
   * When retention cold-archived this conversation (ISO timestamp), or
   * absent while it's hot. Unlike `archivedAt` — the user's own
   * archive action — a cold conversation stays in the list and stays
   * usable: its messages and attachments are gzip-compressed in the
   * database, and opening it restores them transparently. Retention
   * never deletes a chat, its artifacts, or memories.
   */
  coldArchivedAt?: string
  /**
   * True when this conversation is shared with the signed-in user by its
   * creator (view-only: prompting requires forking it onto your own
   * device). Absent on the creator's own conversations.
   */
  sharedWithMe?: boolean
  /**
   * User ids this conversation is shared with (only populated on the
   * creator's own view of a conversation).
   */
  sharedWithUserIds?: string[]
  /**
   * Ephemeral / temporary conversation: held solely in
   * server memory, never persisted to the database, not searchable, not
   * listed in Mission Control, and discarded immediately when closed.
   */
  ephemeral?: boolean
  /** Tool approval mode for this conversation (schema v56). */
  approvalMode?: ConversationApprovalMode
  /** True when the conversation's queue is held (e.g. pending/failed worktree setup). */
  queueHeld?: boolean
  /** Human-readable reason the queue is held, when `queueHeld` is true. */
  queueHeldReason?: string
  title: string
  createdAt: string
  updatedAt: string
}

/**
 * A project (see docs/projects.md): a grouping of
 * conversations with custom instructions applied to every run in it and
 * shared file context. `conversationCount` / `attachmentCount` are the
 * org-scoped counts the list/detail endpoints report.
 */
export interface Project {
  id: string
  orgId: string
  name: string
  /** Free-text description; absent when unset. */
  description?: string
  /** Custom instructions, applied to every conversation in the project. */
  instructions?: string
  conversationCount: number
  attachmentCount: number
  /** What the person asking may do with the project. */
  access: ProjectAccess
  /** True when anyone besides the owner has access. */
  shared: boolean
  /** Absent when the project has no owner; workspace admins manage it then. */
  ownerUserId?: string
  /** Saved commands; absent when there are none. */
  commands?: ProjectCommand[]
  createdAt: string
  updatedAt: string
}

/** A named command an editor saved for a project's chats. */
export interface ProjectCommand {
  id: string
  name: string
  /** One line, run in the chat's folder. */
  command: string
  /** Where its dev server answers, for the in-app browser. */
  previewUrl?: string
  /** Run after a chat gets its own worktree. At most one per project. */
  setup?: boolean
  /** Who last wrote `command`; set by the hub. Others must approve it to run it. */
  updatedBy?: string
}

/** `use`: see it and chat with it. `edit`: also change it. `manage`: also share and delete it. */
export type ProjectAccess = 'use' | 'edit' | 'manage'
export type ProjectShareLevel = 'use' | 'edit'

/** Who a project is shared with, as `GET /api/projects/:id/sharing` reports it. */
export interface ProjectSharing {
  /** Level for everyone in the workspace, or null. */
  workspace: ProjectShareLevel | null
  people: { userId: string; name: string; level: ProjectShareLevel }[]
  groups: { groupId: string; name: string; level: ProjectShareLevel }[]
  /** Workspace groups the project can be shared with. */
  availableGroups: { id: string; name: string }[]
}

/** `PUT /api/projects/:id/sharing`: the complete new list. */
export interface ProjectSharingInput {
  workspace: ProjectShareLevel | null
  people: { userId: string; level: ProjectShareLevel }[]
  groups: { groupId: string; level: ProjectShareLevel }[]
}

/**
 * A local provider endpoint configured for one device (Settings →
 * Providers): Ollama / LM Studio / vLLM, or another OpenAI-compatible
 * server (`custom`). `models` is the custom endpoint's stored model list
 * (built-in kinds are discovered live, so theirs is empty here).
 * `delivered` means the hub wrote the endpoint into a remote device's
 * OpenCode config; `deliveredStale` means the stored endpoint changed
 * since that delivery and needs re-delivering. `defaultBaseUrl` is the
 * loopback endpoint OpenCode probes for the kind (null for `custom`).
 * `hasApiKey` says an API key is stored for the endpoint, sealed on the
 * hub — the key itself is write-only and never returned; endpoints that
 * require authentication (a `Bearer` key) need one before discovery or a
 * run can succeed.
 */
export type LocalProviderKind = 'ollama' | 'lmstudio' | 'vllm' | 'unsloth' | 'custom'

/**
 * Optional versioned capabilities reported by an Unsloth Studio endpoint.
 * Every field is absent when the server did not state it.
 *
 * MoreHelm never enables server-side tools on a model server (`enable_tools`
 * is never sent): tools always run on the user's device.
 */
export interface UnslothStudioCapabilities {
  version?: string
  chat?: boolean
  embeddings?: boolean
  transcription?: boolean
  images?: boolean
  /** True only when the server advertises its own tool-execution capability. */
  serverToolsAdvertised?: boolean
}

export interface DeviceLocalProvider {
  deviceId: string
  provider: string
  kind: LocalProviderKind
  baseUrl: string
  models: string[]
  hasApiKey: boolean
  delivered: boolean
  deliveredAt?: string
  deliveredStale: boolean
  defaultBaseUrl: string | null
}

/** Configured local endpoints for one device. */
export interface DeviceLocalProviders {
  deviceId: string
  providers: DeviceLocalProvider[]
}

/** Who in the workspace may see and run an org-shared model endpoint. */
export type SharedModelVisibility = 'all' | 'groups'

/**
 * A workspace-shared model endpoint (Ollama, LM Studio, vLLM, Unsloth Studio,
 * or OpenAI-compatible API) proxied through the hub so authorized users can
 * run its models from any paired device without receiving upstream API keys.
 */
export interface OrgSharedModel {
  id: string
  orgId: string
  slug: string
  name: string
  kind: LocalProviderKind
  /** Upstream base URL (redacted to empty string for non-admin members). */
  baseUrl: string
  models: string[]
  hasApiKey: boolean
  visibility: SharedModelVisibility
  /** Group IDs allowed when `visibility === 'groups'` (empty for non-admins). */
  allowedGroupIds: string[]
  enabled: boolean
  /** Hosting device binding when shared from a paired computer (e.g. over Outbound Tunnel). */
  sourceDevice?: import('./shared-models.js').SharedModelSourceDevice | null
  createdAt: string
  updatedAt: string
}

/** A workspace group (manual or SCIM-synced) used for shared model access and role mapping. */
export interface OrgGroup {
  id: string
  orgId: string
  displayName: string
  externalId: string | null
  mappedRole: Role | null
  memberUserIds: string[]
  createdAt: string
  updatedAt: string
}

/** A local endpoint probed on demand (`POST .../local-providers/:provider/discover`). */
export interface LocalProviderProbe {
  provider: string
  kind: LocalProviderKind
  baseUrl: string
  models: ProviderModel[]
  /** Optional capabilities reported by an Unsloth Studio endpoint. */
  capabilities?: UnslothStudioCapabilities
  /** Human reason when the probe failed (models is empty then). */
  error?: string
}

/** One allowlisted loopback model server discovered by button-triggered scan. */
export type ModelServerScanSource = 'loopback' | 'device-loopback' | 'paired-device' | 'tailscale'

export interface DiscoveredModelServer {
  kind: LocalProviderKind
  provider: string
  label: string
  port: number
  baseUrl: string
  models: ProviderModel[]
  capabilities?: UnslothStudioCapabilities
  source?: ModelServerScanSource
  hostLabel?: string
}

/** Result of `POST /api/devices/:deviceId/local-providers/scan`. */
export interface ModelServerScanResult {
  deviceId: string
  scannedAt: string
  targetsChecked: Exclude<LocalProviderKind, 'custom'>[]
  hostsChecked?: number
  servers: DiscoveredModelServer[]
}

/** Status of the hub's own installer-configured Open Terminal device. */
export interface HubOpenTerminalStatus {
  configured: boolean
  connected: boolean
  name?: string
  baseUrl?: string
  deviceId?: string
}

/**
 * How a provider authenticates on a device, as detected from the device's
 * own OpenCode auth listing (`opencode auth list`, local devices only).
 *
 * `chatgpt-subscription` is OpenAI's OAuth sign-in ("Sign in with
 * ChatGPT"): usage counts against the user's ChatGPT plan, never
 * per-token API billing. `api-key` is a key login held by the device's
 * OpenCode (however it got there). Detection reads only the listing's
 * structure — integration ids and connection methods — never labels or
 * credential material.
 */
export type ProviderAuthKind = 'chatgpt-subscription' | 'api-key' | 'external'

/** Detected device-side authentication for one provider. */
export interface ProviderDeviceAuth {
  /** Auth kinds present on the device for this provider, active first. */
  kinds: ProviderAuthKind[]
  /** The kind OpenCode will actually use (its active connection). */
  active: ProviderAuthKind | null
}

/** One provider a device's agent offers, with its models. */
export interface DeviceProvider {
  /** Provider id (`anthropic`, `openai`, …). */
  id: string
  /** Display name. */
  name: string
  /** Whether the provider's models were discovered successfully. */
  available: boolean
  /** Human reason when `available` is false. */
  error?: string
  models: ProviderModel[]
  /**
   * Detected device-side authentication for this provider, when the hub
   * could check (local devices). Absent when it could not — never a guess.
   */
  auth?: ProviderDeviceAuth
}

/**
 * A device's ChatGPT subscription sign-in state, as detected from its
 * OpenCode auth listing (local devices only; the field is absent on the
 * response when the hub could not check, and always absent for remote
 * devices, whose sign-ins the hub cannot inspect).
 */
export interface ChatGptSubscriptionStatus {
  /** A ChatGPT (OAuth) sign-in exists in the device's OpenCode. */
  connected: boolean
  /**
   * The subscription is what this response's OpenAI models run on: the
   * sign-in is the device's active OpenAI login AND the displayed
   * OpenAI row is the subscription's own. A configured endpoint
   * reusing the `openai` id replaces that row in the merge, and the
   * status then reports not-active rather than claiming plan usage
   * for the endpoint's models.
   */
  active: boolean
  /** The device's OpenCode also holds an OpenAI API-key login. */
  deviceApiKey: boolean
  /**
   * The kind of the device's active OpenAI login, or null when it has
   * none. Dormant-state copy names this kind — an `external` active
   * login is not an API key.
   */
  activeKind: ProviderAuthKind | null
}

/** The default models for new chats: the organization's and the signed-in person's own. */
export interface DefaultModels {
  org: string | null
  user: string | null
}

/** `GET /api/default-model`: the defaults, and what can be chosen without asking a computer. */
export interface DefaultModelSettings extends DefaultModels {
  /** The workspace's allowed models; null when every model is allowed. */
  allowedModels: string[] | null
  /** The workspace's disabled models/providers (e.g. `opencode/*`); null when none are blocked. */
  blockedModels?: string[] | null
  /** Models shared with the signed-in person; they work on every computer. */
  shared: DeviceProvider[]
}

/** What a new chat on one computer starts with when no model is picked. */
export interface ChatDefault {
  /** Null leaves the choice to the computer's agent (`DeviceProviders.defaultModel`, when known). */
  model: string | null
  /** `rules`: every default was skipped, so the first model the workspace allows is used. */
  source: 'user' | 'org' | 'rules' | 'computer'
  /** Defaults that were skipped, and why. */
  missing: { model: string; source: 'user' | 'org'; reason: 'unavailable' | 'not-allowed' }[]
}

/** Providers/models discovered on one device (Settings → Providers). */
export interface DeviceProviders {
  deviceId: string
  providers: DeviceProvider[]
  /** The device's default model (`<provider>/<model>`), when known. */
  defaultModel: string | null
  /** What a new chat here starts with when no model is picked. */
  chatDefault?: ChatDefault
  /** Human reason when discovery itself failed (no providers listed). */
  error?: string
  /**
   * Non-fatal discovery warnings — conditions the hub tolerated and
   * continued past (for example an agent speaking a different ACP
   * protocol version than the hub). Discovery still produced the
   * provider list; the warnings say what to fix when convenient.
   */
  warnings?: string[]
  /**
   * Per-provider credential status on this device, one row per provider the
   * org has a stored key for or the device offers models for. `deviceModels`
   * is discovery only — whether the device offers models for the provider —
   * never a read of the device's own secrets.
   */
  credentials?: DeviceProviderCredentialStatus[]
  /**
   * The device's ChatGPT subscription sign-in state, when the hub could
   * check (local devices only). Absent when it could not check — the UI
   * must not read absence as "not connected".
   */
  chatgpt?: ChatGptSubscriptionStatus
  /** Google AI Ultra (OpenCode) sign-in state; absent when unknown (see google-ai-plan.ts). */
  googleAiPlan?: import('./google-ai-plan.js').GoogleAiPlanStatus
}

/**
 * Credential status of one provider on one device (Settings → Providers).
 *
 * `delivered` means the hub wrote its sealed key for this provider into the
 * device's OpenCode config (see `device_provider_credentials`); `deviceModels`
 * counts the models the device currently offers for the provider, whatever
 * the source of its key. A provider with models but no delivery is using a
 * key its own user configured (`opencode auth login`).
 */
export interface DeviceProviderCredentialStatus {
  /** Provider id (`anthropic`, `openai`, …). */
  provider: string
  /** The org has a hub-stored key for this provider. */
  hubStored: boolean
  /** The hub delivered its key for this provider to this device. */
  delivered: boolean
  /** When the hub key was delivered to this device, if delivered. */
  deliveredAt?: string
  /** How many models the device currently offers for this provider. */
  deviceModels: number
}

/** A hub key delivered to one device, as the deliver endpoint answers it. */
export interface DeviceCredentialDelivery {
  deviceId: string
  provider: string
  envVar: string
  deliveredAt: string
}

/** Agent health of one device (`GET /api/devices/:deviceId/health`). */
export interface DeviceAgentHealth {
  deviceId: string
  /** Whether the device's agent (`opencode`) can run a turn right now. */
  agentAvailable: boolean
  /** Whether the device itself answered, even if its agent cannot run. */
  reachable?: boolean
  /** Human reason when `agentAvailable` is false. */
  error?: string
}

/**
 * A stored provider credential as the API exposes it: the provider, the
 * environment variable the key is injected under for local runs, and whether
 * one is set. The secret itself is write-only and never returned.
 */
export interface ProviderCredential {
  provider: string
  envVar: string
  hasCredential: boolean
  updatedAt: string
}

/** An MCP server type as OpenCode configures it (`mcp.servers.<name>`). */
export type McpServerType = 'local' | 'remote'

/** Whether an org MCP server / `.mcpb` bundle is allowed on all workspace devices or only selected devices. */
export type McpDeviceScope = 'all' | 'selected'

/** Workspace `open-terminal` device entry returned to org admins for MCP device-permit selection. */
export interface OrgPermitDevice {
  id: string
  name: string
  kind: string
  ownerUserId: string
  ownerName: string
  ownerEmail?: string | null
  disconnectedAt: string | null
}

export type McpHostingMode = 'device' | 'hub'
export type McpSandboxMode = 'process' | 'docker'
export type HostedMcpProcessState = 'stopped' | 'running' | 'error'

export interface HostedMcpServerStatus {
  name: string
  hostingMode: McpHostingMode
  sandboxMode: McpSandboxMode
  state: HostedMcpProcessState
  toolCount: number
  lastError?: string
  updatedAt?: string
}

export interface HostedMcpStatusResponse {
  dockerAvailable: boolean
  servers: HostedMcpServerStatus[]
}

export interface HostedMcpTestTool {
  name: string
  description?: string
}

export interface HostedMcpTestResponse {
  ok: boolean
  tools: HostedMcpTestTool[]
  durationMs: number
  error?: string
}

/**
 * A hub-managed MCP server definition as the API exposes it: the command
 * (local) or URL (remote) is shown, but environment variables and headers
 * are write-only — only whether any are stored is reported, never a value.
 */
export interface McpServer {
  name: string
  type: McpServerType
  /** Command words for a local server; null for a remote server. */
  command: string[] | null
  /** URL for a remote server; null for a local server. */
  url: string | null
  /** Whether the hub server is enabled (delivered as `disabled: true` when off). */
  enabled: boolean
  /** Whether any environment variables (local) are stored for this server. */
  hasEnvironment: boolean
  /** Whether any headers (remote) are stored for this server. */
  hasHeaders: boolean
  updatedAt: string
  /** Whether a local stdio MCP server runs on paired devices ('device') or directly on the hub ('hub'). */
  hostingMode?: McpHostingMode
  /** Isolation mode for hub-hosted stdio servers ('process' or 'docker'). */
  sandboxMode?: McpSandboxMode
  /** Whether any workspace device may run this server ('all') or only permitted devices ('selected'). */
  deviceScope: McpDeviceScope
  /**
   * Permitted device IDs when `deviceScope === 'selected'` (empty when `'all'`).
   * Org owners/admins receive all permitted devices; non-admin members only see
   * device IDs they personally own (never leaking other members' device IDs).
   */
  allowedDeviceIds: string[]
  /** True when a self-contained `.mcpb` archive bundle is stored for this server. */
  hasBundle?: boolean
  /** SHA-256 hex digest of the stored `.mcpb` archive, or null when no bundle is attached. */
  bundleSha256?: string | null
  /** Size in bytes of the stored `.mcpb` archive, or null when no bundle is attached. */
  bundleSizeBytes?: number | null
  /** Original filename of the stored `.mcpb` archive, or null when no bundle is attached. */
  bundleFilename?: string | null
  /** Optional display name preserved from `.mcpb` bundle metadata. */
  displayName?: string
  /** Optional description preserved from `.mcpb` bundle metadata. */
  description?: string
  /** Declared per-user configuration fields (keys/metadata only; never secret values). */
  userConfig?: McpUserConfigField[]
  /**
   * Why the hub won't attach this server to a hub-local chat run (#71),
   * when it won't: disabled by an admin, or a local (stdio) server
   * while `MOREHELM_ALLOW_HUB_LOCAL_ORG_MCP` is off. Absent when the
   * server can run hub-locally. Remote-URL validation is deliberately
   * not folded in here — DNS is rechecked fail-closed at run start and
   * a refusal there names the server, so a transient outage doesn't
   * make the picker claim the server is permanently unavailable.
   * Device runs aren't governed by this field either: an
   * open-terminal device loads whatever its own MCP sync delivered.
   */
  hubLocalUnavailableReason?: string
}

/**
 * Delivery status of one hub MCP server on one device (Settings → Providers).
 *
 * `delivered` means the hub wrote this server into the device's OpenCode
 * config (`mcp.servers.<name>`, see `device_mcp_servers`); `deliveredEnabled`
 * is the enabled flag as delivered, which can lag the hub flag until the
 * server is delivered again. `definitionDeleted` means the hub definition
 * was deleted while the delivery stands — the row survives so the server
 * can still be removed from the device.
 */
export interface DeviceMcpStatus {
  name: string
  type: McpServerType
  enabled: boolean
  delivered: boolean
  /** Enabled flag as delivered to this device, if delivered. */
  deliveredEnabled?: boolean
  /** When the server was delivered to this device, if delivered. */
  deliveredAt?: string
  /** The hub definition was deleted while the delivery stands. */
  definitionDeleted?: boolean
  /**
   * The device owner selected this server for this device (#45), bound
   * to the target they chose. A suspended selection (the target changed
   * under them) reads as not selected, exactly like a chat opt-in.
   */
  selected: boolean
  /**
   * Present and `false` when `deviceScope === 'selected'` and this device is
   * not permitted by a workspace admin (omitted when permitted).
   */
  permitted?: boolean
  /**
   * The delivered entry still holds credentials the hub has since
   * rotated, deleted, disabled or repointed (#48), because the device
   * wasn't reachable when the hub tried to fix it. The hub retries on
   * reconnect and before the next run on the device; syncing by hand
   * does the same job.
   */
  credentialsStale?: boolean
  /** Why the entry is stale, in words the owner can act on. */
  credentialsStaleReason?: string
  /**
   * `revoked` entries are ones the hub took back, and a run won't
   * start while one stands. `unvalidatable` ones are servers nobody
   * revoked that the hub couldn't check -- DNS answering privately,
   * secrets that won't open -- so they're shown and retried, and a
   * forced sync removes them, but they don't block the device.
   */
  credentialsStaleKind?: 'revoked' | 'unvalidatable'
}

/** An MCP server delivered to one device, as the deliver endpoint answers it. */
export interface McpDelivery {
  deviceId: string
  name: string
  enabled: boolean
  deliveredAt: string
}

/** Result of `POST /api/devices/:deviceId/mcp/servers/:name/enable` (1-click member enable). */
export interface McpExtensionEnableResult {
  ok: true
  deviceId: string
  name: string
  selected: boolean
  delivered: boolean
  credentialsSaved: boolean
  sync: McpSyncResult
  servers: DeviceMcpStatus[]
}


/**
 * An attachment on a chat message, as the API exposes it: metadata only,
 * never the bytes (those come from
 * `GET /api/conversations/:id/attachments/:attachmentId`).
 */
export interface ChatAttachment {
  id: string
  filename: string
  mimeType: string
  sizeBytes: number
  /** Number of indexed RAG text chunks for project attachments (omitted for chat attachments). */
  chunkCount?: number
  createdAt: string
}

/** One ranked citation hit from `POST /api/projects/:id/search`. */
export interface ProjectSearchHit {
  id: string
  attachmentId: string
  filename: string
  location: string
  citation: string
  chunkIndex: number
  content: string
  excerpt: string
  score: number
  tokenEstimate: number
}

/** Response of `POST /api/projects/:id/search`. */
export interface ProjectSearchResponse {
  projectId: string
  query: string
  totalIndexedFiles: number
  totalChunks: number
  results: ProjectSearchHit[]
}

export interface ChatMessage {
  id: string
  conversationId: string
  role: 'user' | 'assistant' | 'system'
  content: string
  toolName?: string
  /** Attachments on this message (user messages only, so far). */
  attachments?: ChatAttachment[]
  /**
   * True when a checkpoint rewind undid the run this message belongs to
   * (see docs/checkpoints.md). The message stays visible but renders
   * struck/inactive; new prompts continue from the rewound point.
   */
  rewound?: boolean
  /** Parent message id in the conversation branch tree (absent on root messages). */
  parentMessageId?: string
  /** 0-based index of this message among its siblings (present only when `branchCount > 1`). */
  branchIndex?: number
  /** Total sibling branch count at this turn (present only when `> 1`). */
  branchCount?: number
  /** Ordered sibling message ids sharing the same parent (present only when `branchCount > 1`). */
  siblingMessageIds?: string[]
  /**
   * Ordered text, thinking and tool steps of an assistant reply. The text
   * parts joined together equal `content`. Absent on replies without steps
   * and on messages stored before steps were kept: render `content` then.
   */
  parts?: MessagePart[]
  /** Optional 1–3 follow-up prompt suggestions emitted at the end of an assistant reply. */
  suggestedPrompts?: string[]
  /** Creator-only metadata for memories auto-saved (or queued for approval) during this turn. */
  savedMemories?: SavedMemoryNotice[]
  createdAt: string
}

/**
 * Synthetic permission option id accepted by `POST /api/conversations/:id/permissions/:requestId`
 * (or paired with `{ optionId, allowForChat: true }`) to allow a safe, non-destructive
 * tool for the remainder of the conversation.
 */
export const ALLOW_FOR_CHAT_OPTION_ID = 'allow_for_chat'

/** Result of `POST /api/conversations/:id/messages/:messageId/branch`. */
export interface BranchPromptResult {
  ok: boolean
  queued: boolean
  conversationId: string
  messageId: string
  parentMessageId: string | null
}

/** Result of `POST /api/conversations/:id/branches/select`. */
export interface BranchSelectResult {
  ok: boolean
  conversationId: string
  activeLeafMessageId: string
  messages: ChatMessage[]
}

/* ------------------------------------------------------- offline queue -- */

/**
 * Lifecycle of one queued prompt (see docs/offline-queue.md). `queued`
 * while waiting for the device; `started` once the drain loop started
 * its run (the item then leaves the visible list — the run's own user
 * message replaces it); `expired` when 24 h passed undelivered;
 * `failed` when the drain could not start it for a permanent reason
 * (`error` says why); `cancelled` is only reported by the cancel
 * endpoint's response — cancelled rows are deleted, not stored.
 */
export type QueuedPromptStatus = 'queued' | 'paused' | 'started' | 'expired' | 'failed' | 'cancelled'

/**
 * One prompt queued for an offline device (`GET
 * /api/conversations/:id/queued-prompts`). The payload mirrors what a
 * normal send accepts: the text plus the turn's attachment ids; the
 * conversation's stored model/cwd/plan mode apply when the run starts.
 */
export interface QueuedPrompt {
  id: string
  conversationId: string
  userId: string
  deviceId: string
  text: string
  attachmentIds: string[]
  status: QueuedPromptStatus
  /** Why the item failed, when it did. */
  error?: string
  createdAt: string
  /** ISO-8601 instant after which the item expires undelivered (createdAt + 24 h). */
  expiresAt: string
  /** ISO-8601 time the item left the queue (started / expired / failed). */
  resolvedAt?: string
}

/** Result of `POST /api/conversations/:id/prompt`: a started run, or a queued prompt when the device is down or queue is held. */
export interface PromptResult {
  ok: boolean
  queued: boolean
  conversationId: string
  /** The stored prompt, when a run started. */
  messageId?: string
  queuedPrompt?: QueuedPrompt
  /** True when queued because the conversation's queue is held (e.g. worktree setup). */
  queueHeld?: boolean
  queueHeldReason?: string
}

/** What a {@link SearchHit} matched: a message body, a conversation title, or a project. */
export type SearchHitKind = 'message' | 'conversation' | 'project'

/**
 * One full-text search hit (`GET /api/search`, see docs/chat-search.md).
 * `snippet` is a `ts_headline` excerpt with matches wrapped in
 * `<mark>…</mark>` — data, not HTML: clients must render it as text
 * (splitting on the markers), never as markup. `conversationId` (and
 * `messageId` for message hits) are the deep-link target; project hits
 * carry `projectId` instead.
 */
export interface SearchHit {
  kind: SearchHitKind
  orgId: string
  orgName?: string
  conversationId?: string
  conversationTitle?: string
  projectId?: string
  projectName?: string
  messageId?: string
  /** Message role for message hits (`user` / `assistant` / `system`). */
  role?: string
  /** Conversation title, or project name for project hits. */
  title: string
  snippet: string
  /** `ts_rank` score; higher is a better match. */
  rank: number
  /** Message creation time, or the row's last-update time for title/project hits. */
  createdAt: string
}

/** `GET /api/search` response: the (trimmed) query and its ranked hits. */
export interface SearchResponse {
  query: string
  hits: SearchHit[]
  /** Number of hits returned (after the limit is applied). */
  total: number
  /** Visible compressed chats whose message bodies aren't searched (titles are). */
  coldConversations?: number
}

export interface Usage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /**
   * Context tokens at the agent's last report for this run, not the
   * largest it mentioned: context shrinks when a run compacts, and
   * the meter should show where the run ended. Zero means the agent
   * never reported it. Context is a level, never a total — nothing
   * may sum it across runs.
   */
  contextUsed: number
  /** Window the agent measured that context against, when it reported one. */
  contextSize?: number
  durationMs: number
  ttftMs: number
}

/**
 * The first desktop action a run wants to take, exactly as the hub
 * validated it. This is what makes a computer-use approval card
 * answerable: for `desktop_type` the creator sees the literal text,
 * because "the agent wants to type" isn't a decision anyone can
 * reason about. The server's sharee redactor removes this whole
 * object, so a shared conversation never carries it.
 */
export interface ComputerUseFirstAction {
  tool: 'desktop_click' | 'desktop_type' | 'desktop_key' | 'desktop_scroll'
  /** Literal text for `desktop_type`. */
  text?: string
  /** Key combo for `desktop_key`. */
  key?: string
  x?: number
  y?: number
  button?: string
  double?: boolean
  direction?: string
  amount?: number
}

/** Why a hub computer-use approval ended the way it did. */
export type ComputerUseApprovalReason =
  | 'approved'
  | 'denied'
  | 'timeout'
  | 'cancelled'
  | 'run_finished'
  | 'toggle_off'
  | 'plan_mode'
  | 'device_disconnected'
  | 'device_deleted'
  | 'member_cleanup'
  | 'governance_off'
  | 'transport_disconnect'
  | 'revoked'

export interface AgentQuestion {
  key: string
  header: string
  prompt: string
  options: { value: string; label: string; description?: string }[]
  multiple: boolean
  /** A typed answer is accepted, instead of (or with several choices, besides) the options. */
  freeText: boolean
}

/** Per question key: the chosen option values and/or the typed answer. */
export type QuestionAnswers = Record<string, { picked: string[]; text: string }>

export type QuestionOutcome = 'answered' | 'skipped' | 'expired' | 'cancelled'

export type StreamEvent =
  | { type: 'message.delta'; text: string }
  | { type: 'thinking.delta'; text: string }
  | { type: 'tool.call'; id: string; name: string; args: unknown }
  | { type: 'tool.result'; id: string; ok: boolean; result?: unknown }
  | {
      type: 'permission.request'
      id: string
      tool: string
      options: { id: string; label: string }[]
      /**
       * Id of the ACP tool call the permission is for, and its raw input
       * arguments when the agent supplied them. The chat UI uses `args` to
       * render an edit diff (Accept = allow once, Reject = reject) before
       * answering; absent for agents that do not report the call.
       */
      toolCallId?: string
      args?: unknown
      /**
       * True only when `tool` came from a structured `toolCall.name` (or the
       * deterministic mock harness), never from agent-controlled prose
       * `toolCall.title`. Server-side chat-allowlist checks fail closed unless
       * this is explicitly `true`.
       */
      toolNameVerified?: boolean
      /**
       * True when the server permits adding this non-destructive tool to the
       * conversation's in-memory allowlist (`allowForChat: true`). Never set
       * for mutating, connector write, computer-use, or plan-mode permissions.
       */
      allowForChatEligible?: boolean
    }
  | {
      /** The agent is waiting for the run's owner to answer (ACP form elicitation). */
      type: 'question.request'
      id: string
      questions: AgentQuestion[]
      /** ISO-8601: when the hub gives up and lets the agent carry on without an answer. */
      expiresAt: string
    }
  | { type: 'question.resolved'; id: string; outcome: QuestionOutcome }
  | {
      type: 'permission.auto_approved'
      tool: string
      toolCallId: string
      approvalMode: ConversationApprovalMode
      sandboxMode: DeviceSandboxMode
    }
  | {
      /**
       * The hub itself is asking, before it dispatches the first
       * mutating desktop tool of a run. Unlike `permission.request`
       * this doesn't depend on how the harness on the device is
       * configured: the hub implements the desktop tools, so it can
       * simply not act until the owner answers. Allowing covers
       * clicking, typing, keys and scrolling for the rest of this
       * run only; denying (or letting it time out) refuses desktop
       * actions for the rest of the run while looking keeps working.
       */
      type: 'computer_use.approval_request'
      id: string
      /** Canonical first tool (`desktop_type` etc.); safe for sharees. */
      tool: string
      deviceName: string
      options: { id: string; label: string }[]
      /** ISO-8601 moment the hub stops waiting and treats it as no. */
      expiresAt: string
      /** Absent only in a sharee's redacted stream. */
      firstAction?: ComputerUseFirstAction
    }
  | {
      /** Clears the approval card in every tab, live or replaying. */
      type: 'computer_use.approval_resolved'
      id: string
      decision: 'allowed' | 'denied'
      reason: ComputerUseApprovalReason
    }
  | {
      /**
       * A live context reading from the agent, as it reported it.
       * Deliberately separate from `usage`, which arrives once at the
       * end for accounting: the meter wants every reading, including
       * one that went down after a compaction, and accounting wants
       * exactly one row.
       */
      type: 'context'
      used: number
      size?: number
    }
  | {
      /**
       * The agent is compacting this run's context, or has finished.
       * The agent's summary never rides along — the hub doesn't store
       * it or show it, because a summary the model wrote for itself
       * isn't transcript the user can trust or edit. `usedBefore` and
       * `usedAfter` appear only together, and only when context
       * reports actually bracketed the compaction; one side alone
       * would invite the reader to invent the other.
       */
      type: 'compaction'
      id: string
      status: 'in_progress' | 'completed' | 'failed' | 'cancelled'
      usedBefore?: number
      usedAfter?: number
    }
  | { type: 'usage'; usage: Usage }
  | {
      /** Creator-only quiet notice of memories auto-saved or queued during a completed turn. */
      type: 'memory.saved'
      memories: SavedMemoryNotice[]
    }
  | { type: 'done'; suggestedPrompts?: string[] }
  | { type: 'error'; message: string }

/** One changed file in a `git status` report. */
export interface GitFileStatus {
  /** Path relative to the repository root. */
  path: string
  /** Human status: modified, added, deleted, renamed, untracked, conflict. */
  status: string
  staged: boolean
  unstaged: boolean
  additions: number
  deletions: number
}

/** Git status of a workspace, as `GET /api/devices/:id/git` reports it. */
export interface GitStatus {
  /** False when the directory is not inside a git repository. */
  isRepo: boolean
  /** Current branch ('' when detached / not a repo). */
  branch: string
  /** Upstream branch ('' when none). */
  upstream: string
  ahead: number
  behind: number
  files: GitFileStatus[]
  /** Repository root the report is for, when known. */
  root?: string
  /**
   * Human reason the status could not be produced for this device
   * (e.g. git is only available on open-terminal devices). A present
   * `unavailable` means the rest of the report is empty, not an error.
   */
  unavailable?: string
}

/** Unified diff of one file or the whole working tree (`GET /api/devices/:id/git/diff`). */
export interface GitDiffResult {
  path: string
  staged: boolean
  diff: string
  binary?: boolean
}

/** Result of `POST /api/devices/:id/git/commit`. */
export interface GitCommitResult {
  ok: boolean
  commit?: string
  output?: string
}

/** Result of `POST /api/devices/:id/git/pr`. */
export interface GitPrResult {
  ok: boolean
  url?: string
  number?: number
  output?: string
}

/** Local branches and the newest commits of the current one. */
export interface GitRefs {
  /** Empty when HEAD is detached. */
  current: string
  branches: string[]
  /** What the current branch is compared against, when one can be told. */
  base: string | null
  commits: { sha: string; author: string; date: string; subject: string }[]
}

export interface GitCompare {
  diff: string
  truncated?: boolean
}

export type TerminalClientFrame =
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'close' }

export type TerminalServerFrame =
  | { type: 'output'; data: string }
  | { type: 'exit'; code: number }
  | { type: 'error'; message: string }

export interface ApiError { error: string }

/* ------------------------------------------------------- mission control -- */

/** Live status of an in-flight run, as Mission Control reports it. */
export type RunStatus = 'running' | 'waiting_approval' | 'finishing'

/** How a finished run ended. */
export type RunOutcome = 'completed' | 'failed' | 'cancelled'

/**
 * One live run in Mission Control (`GET /api/activity`). Sourced from the
 * hub's in-memory run registry — the same state the chat routes drive — so a
 * row exists exactly while the run does. `status` is `waiting_approval` when
 * at least one permission request is unanswered, whether the harness or
 * the hub's own computer-use gate raised it; that is the actionable
 * state the view highlights.
 */
export interface ActivityRun {
  conversationId: string
  orgId: string
  orgName: string
  conversationTitle: string
  deviceId: string
  deviceName: string
  /** ACP model value (`<provider>/<model>`); absent means the device default. */
  model?: string
  harness: HarnessId
  status: RunStatus
  /** ISO-8601 start of the run. */
  startedAt: string
  /** Milliseconds since `startedAt`, computed by the server at read time. */
  elapsedMs: number
  /** User who started the run. */
  userId: string
  userName: string
  /** How many permission requests are waiting on an answer. */
  pendingApprovals: number
  /** Name of the scheduled task that fired this run, when it was one (see docs/scheduled-tasks.md). */
  scheduledTaskName?: string
}

/** One finished run in Mission Control's recent list (last 24 h). */
export interface RecentRun {
  conversationId: string
  orgId: string
  orgName: string
  conversationTitle: string
  deviceId: string
  deviceName: string
  model?: string
  harness: HarnessId
  userId: string
  userName: string
  startedAt: string
  finishedAt: string
  outcome: RunOutcome
  /** Name of the scheduled task that fired this run, when it was one (see docs/scheduled-tasks.md). */
  scheduledTaskName?: string
}

/** `GET /api/activity`: live runs across every org the user belongs to, plus the last 24 h of finished runs. */
export interface ActivityFeed {
  live: ActivityRun[]
  recent: RecentRun[]
}

/* --------------------------------------------------------- notifications -- */

/** Events that produce in-app notifications. */
export type NotificationType =
  | 'run_finished'
  | 'run_failed'
  | 'approval_needed'
  | 'device_grant'
  | 'device_joined'

/**
 * The pending approval an `approval_needed` notification can answer. The
 * option ids are picked from the agent's offered options when the request
 * arrives (allow-once / reject, mirroring the chat UI's pickers), so the
 * notification's Approve/Deny actions answer through the same
 * `respondPermission` path as the chat pane. `resolved` flips true once the
 * approval is answered through any path (or the run ends).
 */
export interface NotificationApproval {
  requestId: string
  tool: string
  options: { id: string; label: string }[]
  approveOptionId?: string
  denyOptionId?: string
  resolved: boolean
}

/** One per-user notification (`GET /api/notifications`). */
export interface AppNotification {
  id: string
  orgId: string
  type: NotificationType
  title: string
  body: string
  conversationId?: string
  conversationTitle?: string
  deviceName?: string
  /** Present on `approval_needed` notifications. */
  approval?: NotificationApproval
  read: boolean
  createdAt: string
}

/** `GET /api/notifications` response: the newest page plus the unread total. */
export interface NotificationList {
  notifications: AppNotification[]
  unreadCount: number
}

/**
 * Per-user notification preferences. The three event toggles gate in-app
 * notification creation (and therefore push, which only follows a created
 * notification); `pushEnabled` is the master switch for Web Push delivery to
 * the user's stored browser subscriptions. Defaults: events on, push off.
 */
export interface NotificationPreferences {
  runFinished: boolean
  runFailed: boolean
  approvalNeeded: boolean
  pushEnabled: boolean
}

/** `GET /api/notifications/push/public-key`: whether Web Push is available on this hub. */
export interface PushPublicKey {
  enabled: boolean
  publicKey: string | null
}

/* ------------------------------------------------------ personal API tokens -- */

/** What a personal API token may do, on the hub MCP endpoint only. */
export const API_TOKEN_SCOPES = ['chats:read', 'chats:write'] as const
export type ApiTokenScope = (typeof API_TOKEN_SCOPES)[number]
export const MAX_API_TOKEN_DAYS = 365

/** A token as listed: never the token itself. */
export interface ApiTokenSummary {
  id: string
  name: string
  scopes: ApiTokenScope[]
  createdAt: string
  expiresAt: string
  lastUsedAt?: string
}

/* -------------------------------------------------------- scheduled tasks -- */

/**
 * How one scheduled-task fire came about: on time (`scheduled`), late
 * because the hub was down or busy across the fire time (`catch_up` — the
 * missed fires collapse into this one, never a burst), fired by hand
 * from the UI's Run now (`manual`), or by the task's webhook (`webhook`).
 */
export type ScheduledTaskRunKind = 'scheduled' | 'catch_up' | 'manual' | 'webhook'

/**
 * Outcome of one scheduled-task fire. `running` while the run is in flight;
 * the run outcomes (`completed` / `failed` / `cancelled`) once it ends;
 * `failed` also covers a fire that never became a run (device offline,
 * quota exhausted — the error says which); `skipped` when the previous run
 * of the same task was still in flight (a task never overlaps itself).
 */
export type ScheduledTaskRunStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'skipped'

/**
 * One scheduled task (`GET /api/scheduled-tasks`, see docs/scheduled-tasks.md).
 * A task belongs to one user in one org and fires its `prompt` unattended
 * on `cron` (5-field) evaluated in `timezone`. It either creates a fresh
 * conversation per fire from the stored target (device / model / project /
 * cwd / plan mode), or — when `conversationId` is set — fires into that one
 * bound conversation, whose own stored settings then rule. `nextRunAt` is
 * null while disabled (or when the pattern has no future occurrence).
 */
export interface ScheduledTask {
  id: string
  orgId: string
  userId: string
  name: string
  prompt: string
  harness: HarnessId
  deviceId: string
  deviceName?: string
  model?: string
  cwd?: string
  planMode: boolean
  projectId?: string
  projectName?: string
  /** Bound conversation for bound-mode tasks; absent means fresh conversation per fire. */
  conversationId?: string
  conversationTitle?: string
  cron: string
  timezone: string
  enabled: boolean
  nextRunAt?: string
  lastRunAt?: string
  lastOutcome?: ScheduledTaskRunStatus
  lastError?: string
  createdAt: string
  updatedAt: string
  /** Fires once on schedule, then turns itself off. */
  runOnce?: boolean
  /** A webhook secret exists (the secret itself is never returned). */
  hasWebhook?: boolean
}

/** One fire of a scheduled task (`GET /api/scheduled-tasks/:id/runs`). */
export interface ScheduledTaskRun {
  id: string
  taskId: string
  kind: ScheduledTaskRunKind
  status: ScheduledTaskRunStatus
  /** ISO-8601 time the fire happened (the tick that fired it, or the Run now click). */
  firedAt: string
  /** The conversation the fire ran in; absent when the fire never became a run. */
  conversationId?: string
  /** Why the fire failed/was skipped, in the hub's own words. */
  error?: string
  /** ISO-8601 time the run ended; absent while running (or when no run started). */
  finishedAt?: string
}

/* ----------------------------------------------------- cross-chat memory -- */

export type MemoryCategory = 'fact' | 'preference' | 'context'
export type MemorySource = 'user' | 'assistant'

export const MEMORY_CATEGORIES: readonly MemoryCategory[] = ['fact', 'preference', 'context'] as const
export const MAX_MEMORY_CONTENT_LENGTH = 500
export const MAX_MEMORIES_PER_USER = 100

/** One per-user remembered fact or preference injected into fresh sessions. */
export interface UserMemory {
  id: string
  orgId: string
  userId: string
  content: string
  category: MemoryCategory
  source: MemorySource
  sourceConversationId?: string
  enabled: boolean
  createdAt: string
  updatedAt: string
}

/** Quiet metadata for a memory auto-saved (or proposed) during a completed turn. */
export interface SavedMemoryNotice {
  id: string
  content: string
  category: MemoryCategory
  enabled: boolean
  /** True when an existing memory for the same preference/topic was updated in place. */
  updated?: boolean
}

/** Per-user toggles governing cross-chat memory injection and auto-learning. */
export interface MemorySettings {
  enabled: boolean
  autoExtract: boolean
  /** When true, auto-extracted memories wait paused (`enabled: false`) for manual review. Defaults to false. */
  requireApproval?: boolean
}

/** `GET /api/memories`: the caller's memory settings and remembered items. */
export interface MemoryListResponse extends MemorySettings {
  memories: UserMemory[]
}

/* --------------------------------------------------- composer dictation -- */

export type TranscribeBackend = 'openai-compatible' | 'cli'

/** `GET /api/transcribe/status`: whether local server-side audio transcription is available. */
export interface TranscribeStatus {
  localAvailable: boolean
  backend: TranscribeBackend | null
  label?: string
}

/** `POST /api/transcribe` response. */
export interface TranscribeResult {
  text: string
  backend: TranscribeBackend
}

/** `GET /api/voice/capabilities`: whether server-side TTS synthesis is configured. */
export interface VoiceCapabilities {
  serverTtsAvailable: boolean
  defaultVoice?: string
}

/* ------------------------------ per-message response style --------------- */

/**
 * Per-message response style override for chat prompts (distinct from the
 * account-level `ResponseStyle` preset stored in `UserInstructions`).
 */
export type PromptResponseStyle = 'concise' | 'normal' | 'detailed'

export const PROMPT_RESPONSE_STYLES: readonly PromptResponseStyle[] = [
  'concise',
  'normal',
  'detailed',
] as const

export function isPromptResponseStyle(value: unknown): value is PromptResponseStyle {
  return typeof value === 'string' && (PROMPT_RESPONSE_STYLES as readonly string[]).includes(value)
}

/* --------------------------------------------------------- research mode -- */

export type ResearchDepth = 'quick' | 'standard' | 'deep'
export type ResearchRunStatus = 'running' | 'completed' | 'failed' | 'cancelled'

export const RESEARCH_DEPTHS: readonly ResearchDepth[] = ['quick', 'standard', 'deep'] as const

/** One long-running multi-source research run ending in a stored report artifact. */
export interface ResearchRun {
  id: string
  orgId: string
  userId: string
  deviceId: string
  deviceName?: string
  conversationId: string
  projectId?: string
  topic: string
  depth: ResearchDepth
  sources: string[]
  status: ResearchRunStatus
  reportArtifactId?: string
  error?: string
  createdAt: string
  finishedAt?: string
}

/* ------------------------------------ custom instructions & response styles -- */

export type ResponseStyle = 'default' | 'concise' | 'explanatory' | 'formal' | 'direct'

export const RESPONSE_STYLES: readonly ResponseStyle[] = [
  'default',
  'concise',
  'explanatory',
  'formal',
  'direct',
] as const

export const MAX_USER_INSTRUCTIONS_LENGTH = 4_000

/** Per-user profile instructions and response style (separate from cross-chat memory). */
export interface UserInstructions {
  instructions: string
  responseStyle: ResponseStyle
  updatedAt?: string
}

/** Friendly schedule presets the UI offers; each compiles to a 5-field cron string. */
export type SchedulePresetId = 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'custom'

/** Inputs a preset needs beyond its id (`time` is local `HH:MM`, `weekday` is 0=Sunday..6=Saturday, `cron` is the raw expression for the `custom` preset). */
export interface SchedulePresetOptions {
  time?: string
  weekday?: number
  cron?: string
}

/**
 * Compile a friendly preset to the 5-field cron string the hub stores.
 * `custom` returns the caller's own expression (trimmed). Throws on a
 * malformed time/weekday so a form bug fails loudly instead of storing a
 * cron that means something else.
 */
export function compileSchedulePreset(preset: SchedulePresetId, options: SchedulePresetOptions = {}): string {
  if (preset === 'hourly') return '0 * * * *'
  if (preset === 'custom') {
    const cron = (options.cron ?? '').trim()
    if (!cron) throw new Error('the custom preset needs a cron expression')
    return cron
  }
  const time = options.time ?? '09:00'
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time)
  if (!match) throw new Error(`schedule time must be HH:MM, got "${time}"`)
  const minute = Number(match[2])
  const hour = Number(match[1])
  if (preset === 'daily') return `${minute} ${hour} * * *`
  if (preset === 'weekdays') return `${minute} ${hour} * * 1-5`
  // weekly
  const weekday = options.weekday ?? 1
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) {
    throw new Error(`weekday must be 0 (Sunday) to 6 (Saturday), got ${weekday}`)
  }
  return `${minute} ${hour} * * ${weekday}`
}

/* -------------------------------------------------------- checkpoints -- */

/** How a checkpointed file changed during its run. */
export type CheckpointFileKind = 'modified' | 'created' | 'deleted'

/**
 * One file in a checkpoint, as `GET /api/conversations/:id/checkpoints`
 * reports it. The stored pre-image content is never part of this shape —
 * only whether a usable pre-image was captured, and why not when it
 * wasn't (see docs/checkpoints.md).
 */
export interface CheckpointFileEntry {
  /** Absolute path on the conversation's device. */
  path: string
  kind: CheckpointFileKind
  /** True when a rewind can restore this file's pre-run state. */
  captured: boolean
  /** Why no pre-image was captured, when `captured` is false. */
  reason?: string
  /**
   * Whether the run left this file different from how it found it. `null`
   * means the hub could not tell; absent on checkpoints saved before the
   * hub recorded run results.
   */
  changed?: boolean | null
  /** Lines added and removed by the run, only when they could be counted. */
  added?: number
  removed?: number
  /** True once an undo or a rewind put this file back. */
  undone?: boolean
}

/** Change counts for one checkpoint, for the timeline entry. */
export interface CheckpointSummary {
  modified: number
  created: number
  deleted: number
  /** Files known to have changed without a captured pre-image. */
  uncheckpointed: number
}

/**
 * One run's checkpoint (`GET /api/conversations/:id/checkpoints`, see
 * docs/checkpoints.md). Created when the run starts; `finishedAt` is set
 * when the run ends and its entries are final. `userMessageId` is the
 * prompt that started the run — the timeline renders the checkpoint
 * entry right after that message, and a rewind flags every later
 * message as rewound.
 */
export interface ConversationCheckpoint {
  id: string
  conversationId: string
  deviceId: string
  /** Working directory the run used on the device, when one was set. */
  cwd?: string
  userMessageId?: string
  createdAt: string
  finishedAt?: string
  /** Set when this checkpoint was the target of the latest rewind. */
  rewoundAt?: string
  summary: CheckpointSummary
  files: CheckpointFileEntry[]
}

/** One file a rewind could not restore, with the reason. */
export interface RewindMiss {
  path: string
  reason: string
}

/**
 * Result of `POST /api/conversations/:id/checkpoints/:checkpointId/rewind`.
 * A rewind is never silently partial: every affected file is in exactly
 * one of `restored` (pre-image written back), `deleted` (file the undone
 * runs created, now removed) or `notRestored` (with the reason).
 */
export interface RewindResult {
  checkpointId: string
  restored: string[]
  deleted: string[]
  notRestored: RewindMiss[]
  /** How many messages the rewind flagged as rewound. */
  messagesRewound: number
}

/**
 * One file a reply changed (`GET .../checkpoints/:id/changes`, creator only).
 * `ready`: still as the reply left it. `changed`: edited again since.
 * `unknown`: the hub cannot tell. `same`: already as before the reply.
 * `blocked`: no copy from before the reply, so it cannot be undone.
 */
export interface ReplyChange {
  path: string
  state: 'ready' | 'changed' | 'unknown' | 'same' | 'blocked'
  reason?: string
  /** Content before and after the reply: null when the file did not exist, absent when not saved. */
  before?: string | null
  after?: string | null
}

/** Result of `POST .../checkpoints/:id/undo`: files only, messages are not touched. */
export interface UndoResult {
  restored: string[]
  deleted: string[]
  notRestored: RewindMiss[]
}

/* ------------------------------------------------------- rich artifacts -- */

/**
 * One stored rich artifact as the library list shows it (see
 * docs/artifacts.md, "Stored rich artifacts"). Content lives on the
 * detail shape; the summary carries the conversation/project context
 * the library displays. Optional fields are absent (not null) when the
 * artifact has no such link.
 */
export interface RichArtifactSummary {
  id: string
  orgId: string
  kind: RichArtifactKind
  title: string
  /** How the artifact came to exist: materialized from a run's reply, or created through the API. */
  origin: 'run' | 'user'
  currentVersion: number
  conversationId?: string
  conversationTitle?: string
  projectId?: string
  projectName?: string
  /** Assistant message a run-materialized artifact came from. */
  sourceMessageId?: string
  createdBy?: string
  /** Stable opaque token when explicitly published for org-internal link access (#12). Returned to the creator only. */
  orgShareToken?: string
  /** ISO timestamp when org-internal link sharing was enabled (#12). */
  orgSharedAt?: string
  /** ISO timestamp when org-internal link sharing expires (#14). */
  orgShareExpiresAt?: string
  /** True when the creator enabled real-time workspace teammate co-editing. */
  orgEditable?: boolean
  createdAt: string
  updatedAt: string
}

/** Version metadata for one entry in an artifact's history. */
export interface RichArtifactVersionMeta {
  version: number
  createdBy?: string
  createdAt: string
}

/** A stored rich artifact with its current content and full version list. */
export interface RichArtifact extends RichArtifactSummary {
  content: string
  versions: RichArtifactVersionMeta[]
}

/** One historical version's content (`GET /api/artifacts/:id/versions/:n`). */
export interface UserMcpCredentialSummary {
  serverName: string
  hasEnvironment: boolean
  hasHeaders: boolean
  updatedAt: string
}

export interface McpCheckTool {
  name: string
  description?: string
}

/** `POST /api/devices/:deviceId/mcp/servers/:name/check` */
export interface McpCheckResult {
  ok: boolean
  tools: McpCheckTool[]
  /** Why it failed, with stored secrets blanked out. */
  error?: string
}

export interface McpSyncResult {
  deviceId: string
  kind: DeviceKind
  synced: string[]
  /**
   * Hub-delivered entries this sync took off the device (#45): disabled,
   * deleted, deselected, or suspended by a target change. Removal
   * deletes the entry — plaintext secrets included — it doesn't just
   * flag it disabled.
   */
  removed: string[]
  skipped: Array<{ name: string; reason: string }>
  failed: Array<{ name: string; error: string }>
}

export interface OrgSkill {
  slug: string
  name: string
  description: string
  content: string
  contentSha256: string
  sourceRepo?: string
  enabled: boolean
  version: number
  createdBy?: string
  createdAt: string
  updatedAt: string
}

export interface OrgPlugin {
  slug: string
  name: string
  description: string
  version: string
  mcpServers: string[]
  skillSlugs: string[]
  rulesMarkdown: string
  enabled: boolean
  createdBy?: string
  createdAt: string
  updatedAt: string
}

export interface SkillSyncResult {
  deviceId: string
  synced: string[]
  /** Delivered skills this sync pruned: disabled, deleted, or opted out of (#47). */
  removed: string[]
  skipped: Array<{ slug: string; reason: string }>
  failed: Array<{ slug: string; error: string }>
}

export interface OrgGovernancePolicy {
  mandatoryInstructions: string
  allowComputerUse: boolean
  allowEphemeralChats: boolean
  allowOrgArtifactLinks: boolean
  requireSsoLogin: boolean
  requireSandboxedDevices: boolean
  allowAutoApproveUnsandboxed: boolean
  allowedModels: string[] | null
  blockedModels?: string[] | null
  perUserMonthlyTokenLimit: number | null
  conversationRetentionDays: number | null
  siemWebhookUrl: string | null
  hasSiemWebhookSecret: boolean
  updatedAt: string | null
}

/**
 * SIEM delivery health for one workspace (`GET /api/org/governance/siem-delivery`,
 * admins only). Delivery is at-least-once from a durable per-org outbox, so
 * `queued` is what the collector is still owed and `droppedCount` is the
 * honest size of every gap (overflow past the cap, or a backlog whose
 * destination was repointed or cleared) -- an outage can't leave a silent
 * hole in the external audit trail anymore (#70).
 */
export interface SiemDeliveryStats {
  /** Events still owed to the collector, oldest first. */
  queued: number
  /** Oldest queued event's enqueue time, or null when the outbox is empty. */
  oldestQueuedAt: string | null
  /** True while this hub is actively delivering for the workspace. */
  inFlight: boolean
  /** Events dropped for good (overflow, or destination changed/cleared). */
  droppedCount: number
  /** Failed delivery attempts in a row; resets on the next success. */
  consecutiveFailures: number
  lastFailureAt: string | null
  /**
   * Machine-readable last failure: `http_<status>`, `network_error`,
   * `signing_unavailable`, `blocked_destination`, or `redirect_refused`.
   * Never the collector's response body or the webhook URL.
   */
  lastFailureReason: string | null
  lastSuccessAt: string | null
}

export interface LegalDocuments {
  licenseName: string
  termsVersion: string
  summary: string
  licenseText: string
  termsMarkdown: string
  disclaimerMarkdown: string
}

export interface LegalAcceptanceStatus {
  termsVersion: string
  accepted: boolean
  acceptedAt: string | null
}

export interface ScimTokenSummary {
  id: string
  name: string
  tokenPrefix: string
  createdAt: string
  lastUsedAt: string | null
  revokedAt: string | null
}

export interface ScimGroupSummary {
  id: string
  displayName: string
  externalId: string | null
  mappedRole: 'admin' | 'member' | null
  memberCount: number
  updatedAt: string
}

export interface TotpStatus {
  enabled: boolean
  enabledAt: string | null
  recoveryCodesRemaining: number
}

export interface TotpSetupResponse {
  secretBase32: string
  otpauthUri: string
}

export interface DiagnosticCheckItem {
  id: string
  severity: 'ok' | 'warn' | 'critical'
  title: string
  detail: string
  remediation?: string
}

/**
 * Secret-free environment diagnostics (`GET /api/org/diagnostics`).
 *
 * The server scopes what it sends to who's asking, and `scope` says which
 * report this is. Instance admins get `scope: 'instance'` plus the host
 * fields below; workspace-only owners and admins get `scope: 'workspace'`
 * with those fields omitted entirely, because the hub's runtime and
 * deployment posture aren't theirs to inspect. The host fields are
 * therefore optional here — a consumer has to check for them (or check
 * `scope`) rather than assume a workspace admin's report carries them.
 */
export interface OrgDiagnosticsReport {
  scope: 'instance' | 'workspace'
  generatedAt: string
  appVersion: string
  /** Instance scope only. */
  nodeVersion?: string
  schemaVersion: string
  /** Instance scope only. */
  databaseDriver?: 'postgres' | 'pglite'
  /** Instance scope only. */
  posture?: {
    instanceSecretKeyValid: boolean
    publicUrlProtocol: 'https' | 'http-loopback' | 'http-non-loopback' | 'unset'
    localTerminalDisabled: boolean
    tlsEnabled: boolean
    oidcConfigured: boolean
    updatesFeedConfigured: boolean
  }
  workspace: {
    memberCount: number
    ownerCount: number
    totpEnabledMemberCount: number
    activeScimTokenCount: number
    scimGroupCount: number
    deviceCount: number
    localDeviceCount: number
    openTerminalDeviceCount: number
    mcpServerCount: number
    orgSkillCount: number
    orgPluginCount: number
    governance: {
      hasMandatoryInstructions: boolean
      allowComputerUse: boolean
      allowEphemeralChats: boolean
      allowOrgArtifactLinks: boolean
      requireSsoLogin: boolean
      hasAllowedModels: boolean
      hasPerUserQuota: boolean
      conversationRetentionDays: number | null
      siemConfigured: boolean
    }
  }
  checks: DiagnosticCheckItem[]
  aiAdvisorPrompt: string
}

export interface RichArtifactVersionContent {
  artifactId: string
  version: number
  content: string
  createdBy?: string
  createdAt: string
}

/** Per-user org skills prompt opt-out settings (`GET/PUT /api/account/org-skills-settings`). */
export interface UserOrgSkillSettings {
  enabled: boolean
  disabledSlugs: string[]
}

/** Device re-sync outcome returned when saving/deleting a personal MCP credential (#13). */
export interface McpDeviceSyncSummary {
  updated: string[]
  pending: Array<{ deviceId: string; deviceName: string; reason: string }>
}

/** Metadata for one paired Chrome extension bearer token (never carries the plaintext or hash). */
export interface BrowserExtensionToken {
  id: string
  label: string
  tokenPrefix: string
  lastSeenAt: string | null
  revokedAt: string | null
  createdAt: string
}

/** One Chrome tab explicitly approved by the user inside the MoreHelm Chrome extension. */
export interface BrowserExtensionApprovedTab {
  tabId: number
  title: string
  origin: string
  url?: string
  active?: boolean
}

/** Live pairing and presence summary returned by `GET /api/browser-bridge/status`. */
export interface BrowserBridgeStatus {
  paired: boolean
  online: boolean
  lastSeenAt: string | null
  activeTokenCount: number
  approvedTabs: BrowserExtensionApprovedTab[]
}

/** One-time response when minting a Chrome extension pairing token (`POST /api/browser-bridge/tokens`). */
export interface BrowserExtensionMintResult {
  token: BrowserExtensionToken
  bearerToken: string
}

export * from './context-blocks.js'
export * from './activepieces.js'
export * from './tool-search.js'
export * from './mcp-import.js'
export * from './skill-import.js'
export * from './web-search.js'
export * from './triggered-knowledge.js'
export * from './conversation-revision.js'
export * from './inspectable-memory.js'
export * from './assistants.js'
export * from './chat-ergonomics.js'
export * from './safe-url.js'
export * from './artifact-collab.js'
export * from './message-parts.js'
export * from './memory-fences.js'
export * from './next-prompts.js'
export * from './model-policy.js'
export * from './effort.js'
export type { DeviceTunnelTelemetry } from './tunnel-telemetry.js'
export * from './shared-models.js'
