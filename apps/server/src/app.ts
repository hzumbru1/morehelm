/**
 * Fastify application factory for the MoreHelm MVP.
 *
 * `buildApp(db)` wires every feature route onto one instance:
 *   - `@fastify/cookie` for the HttpOnly `wb_session` session cookie
 *   - `@fastify/websocket` for the terminal and live desktop-stream sockets
 *     (`/api/terminals/:deviceId`, `/api/devices/:id/desktop/stream`)
 *   - `@fastify/static` for the built web bundle (`apps/web/dist`, or `WEB_DIST`)
 *     when it exists, plus an SPA fallback to `index.html` for non-`/api` GETs
 *   - auth (including the OIDC SSO endpoints, registered by `registerAuthRoutes`
 *     through `registerOidcRoutes`), devices, the org-scoped workspace link
 *     registry — including the one-click OpenChamber sign-in hand-off
 *     (`GET /api/workspaces/:id/open`, which decrypts the sealed UI password,
 *     logs in over loopback and re-issues the instance's session cookie for the
 *     public URL; see routes/workspaces.ts) — plus the MoreHelm/OpenChamber
 *     provisioning and container lifecycle routes, org member administration,
 *     the instance-admin Settings → Instance routes (`GET`/`PUT
 *     /api/admin/settings`, see routes/settings.ts) plus the instance
 *     status/image-pull/update routes (`GET /api/admin/system`, `POST
 *     /api/admin/system/pull`, and `POST /api/admin/system/update`, which pulls
 *     the image and recreates the managed OpenChamber containers on it — see
 *     routes/system.ts), conversations, chat (SSE),
 *     terminal, files/browser/desktop device proxies (including the live desktop
 *     stream), audit log, usage and usage-quota routes, plus the
 *     Providers/Models surface (`GET /api/devices/:deviceId/providers`, the
 *     agent-health probe `GET /api/devices/:deviceId/health`, and the
 *     sealed provider-credential routes — see routes/providers.ts)
 *   - a JSON error handler / 404 handler, health probes, and the public
 *     desktop update feed (`GET /updates/*`, see routes/updates.ts)
 *
 * It returns the instance synchronously (Fastify boots plugins and routes on
 * `ready()`, which `listen()`/`inject()` await), so callers can either
 * `await buildApp(db)` or `buildApp(db)` and inject directly.
 */
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify'
import cookie from '@fastify/cookie'
import rateLimit from '@fastify/rate-limit'
import staticPlugin from '@fastify/static'
import websocket from '@fastify/websocket'
import type { ConversationContext, Usage } from '@morehelm/shared'
import { reportedContextSize } from '@morehelm/shared'
import type { Db } from './db.js'
import { RATE_LIMITED_ERROR } from './rate-limit.js'
import { HttpError, NotFoundError, requireSession, sendError } from './tenancy.js'
import { registerAuthRoutes } from './routes/auth.js'
import { registerAccountRoutes } from './routes/account.js'
import { registerAuditRoutes } from './routes/audit.js'
import { registerCodeToolRoutes } from './routes/code-tools.js'
import { registerGitRoutes } from './routes/git.js'
import { registerPreviewRoutes } from './routes/preview.js'
import { createGitCheckoutLock } from './git/shared-checkout-guard.js'
import { createWorktreeSetupStore, type WorktreeSetupStore } from './git/worktree-setup-status.js'
import type { PortScannerOptions } from './preview/port-scanner.js'
import type { SourceControlHttpClient } from './source-control/index.js'
import { registerCommitMessageRoute, type CommitMessageRunner } from './routes/commit-message.js'
import { registerDeviceRoutes } from './routes/devices.js'
import { registerNodeTunnelRoutes } from './routes/node-tunnel.js'
import { createNodeTunnelManager, type NodeTunnelManager } from './device/node-tunnel-manager.js'
import { drainThenDisconnect } from './device/tunnel-drain.js'
import { registerLiveWorkShutdown } from './live-work-shutdown.js'
import { registerDeviceGrantRoutes } from './routes/device-grants.js'
import {
  startDeviceGrantExpirySweeper,
  type BrowserTabCloseFn,
  type DeviceGrantDeps,
} from './device-grants.js'
import { registerWorkspaceRoutes } from './routes/workspaces.js'
import { registerProvisionRoutes } from './routes/provision.js'
import { OpenChamberProvisioner } from './openchamber-provisioner.js'
import { OpenTerminalProvisioner } from './open-terminal-provisioner.js'
import { registerMemberRoutes } from './routes/members.js'
import { registerSettingsRoutes } from './routes/settings.js'
import { registerRemoteAccessRoutes } from './routes/remote-access.js'
import { createRemoteAccessManager, type RemoteAccessManager } from './remote-access.js'
import { registerInstanceAdminRoutes } from './routes/instance-admins.js'
import { registerBackupRoutes } from './routes/backup.js'
import { registerOrgOidcRoutes } from './routes/org-oidc.js'
import { registerDefaultModelRoutes } from './routes/default-models.js'
import { registerOrgDeviceRegistrationRoutes } from './routes/org-device-registration.js'
import { registerSystemRoutes, type SystemRouteOptions } from './routes/system.js'
import { registerUpdateFeedRoutes } from './routes/updates.js'
import {
  conversationIdParam,
  registerConversationRoutes,
  requireVisibleConversationRow,
  type ConversationChatSubscribers,
} from './routes/conversations.js'
import { registerProjectRoutes } from './routes/projects.js'
import { registerPromptRoutes } from './routes/prompts.js'
import { registerMemoryRoutes } from './routes/memories.js'
import { registerUserInstructionRoutes } from './routes/user-instructions.js'
import { registerScreenshotHandoffRoutes } from './routes/screenshot-handoff.js'
import { registerTranscribeRoutes } from './routes/transcribe.js'
import { registerArtifactRoutes } from './routes/artifacts.js'
import {
  MAX_ARTIFACT_COLLAB_FRAME_BYTES, registerArtifactCollabRoutes,
  type ArtifactAskAiRunner,
} from './routes/artifact-collab.js'
import { createArtifactCollabHub, type ArtifactCollabHub } from './artifact-collab.js'
import { registerChatRoutes } from './routes/chat.js'
import { registerContextInspectorRoutes } from './routes/context-inspector.js'
import { registerActivepiecesRoutes } from './routes/activepieces.js'
import { registerOAuthConnectorRoutes } from './routes/oauth-connectors.js'
import { registerToolSearchRoutes } from './routes/tool-search.js'
import { registerMcpImportRoutes } from './routes/mcp-import.js'
import { getSharedHostedMcpManager } from './hosted-mcp-runner.js'
import { registerWebSearchRoutes, revokeAllWebSearchGrants } from './routes/web-search.js'
import { invalidateInFlightOAuthRefreshes } from './oauth-connectors.js'
import { registerPendingSlicesRoutes } from './routes/pending-slices.js'
import { registerEphemeralRoutes } from './routes/ephemeral.js'
import { registerCheckpointRoutes } from './routes/checkpoints.js'
import { registerActivityRoutes } from './routes/activity.js'
import { registerNotificationRoutes } from './routes/notifications.js'
import { registerScheduledTaskRoutes } from './routes/scheduled-tasks.js'
import { registerResearchRoutes } from './routes/research.js'
import { registerSearchRoutes } from './routes/search.js'
import { startScheduledTaskScheduler } from './scheduled-tasks.js'
import { registerOfflineQueueRoutes } from './routes/offline-queue.js'
import { drainQueuedPrompts, startOfflineQueueScheduler } from './offline-queue.js'
import { registerOpsHealthRoutes } from './routes/ops-health.js'
import { clearPlanUsageCache } from './plan-usage.js'
import type { CancelAllResult, RunRegistry } from './runs.js'
import { createRunRegistry } from './runs.js'
import { OPEN_RUN_STALE_MS, recoverInterruptedRuns } from './interrupted-runs.js'
import type { KeepAwake } from './keep-awake.js'
import {
  createAcpSessionPool,
  type AcpSession,
  type AcpSessionPool,
} from './harness.js'
import { registerAttachmentRoutes } from './routes/attachments.js'
import { registerProviderRoutes } from './routes/providers.js'
import { registerLocalProviderRoutes } from './routes/local-providers.js'
import { registerMcpRoutes } from './routes/mcp.js'
import type { DnsLookupFn } from './ssrf.js'
import { registerOrgSkillRoutes } from './routes/org-skills.js'
import { registerOrgImportRoutes } from './routes/org-import.js'
import { registerOrgGovernanceRoutes } from './routes/org-governance.js'
import { registerLegalAcceptanceGate, registerLegalRoutes } from './routes/legal.js'
import { legalAcceptanceEnforcedByDefault } from './legal-acceptance.js'
import { buildLoggerOptions } from './logging.js'
import { resumeSiemDelivery, startConversationRetentionScheduler, stopSiemDeliveryQueue } from './org-governance.js'
import { registerScimRoutes } from './routes/scim.js'
import { registerTotpRoutes } from './routes/totp.js'
import { registerDiagnosticsRoutes } from './routes/diagnostics.js'
import type { TailscaleCommandRunner } from './tailscale-diagnostics.js'
import { registerTerminalRoutes } from './routes/terminal.js'
import { registerBrowserRoutes } from './routes/browser.js'
import { registerAgentBrowserRoutes } from './routes/agent-browser.js'
import {
  createAgentBrowserMcpRegistry,
  createAgentBrowserService,
  type AgentBrowserMcpRegistry,
  type AgentBrowserService,
} from './agent-browser/index.js'
import { registerDesktopRoutes } from './routes/desktop.js'
import { registerDesktopStreamRoutes } from './routes/desktop-stream.js'
import { registerComputerUseRoutes } from './routes/computer-use.js'
import { createComputerUseRegistry, type ComputerUseRegistry } from './computer-use.js'
import { registerBrowserBridgeRoutes } from './routes/browser-bridge.js'
import {
  createBrowserBridgeRegistry,
  revokeAllBrowserBridgeGrants,
  type BrowserBridgeRegistry,
} from './browser-bridge.js'
import { registerCadRoutes } from './routes/cad.js'
import {
  createCadMcpRegistry,
  revokeAllCadMcpGrants,
  type CadMcpRegistry,
} from './cad-mcp.js'
import { createCadRunner, type CadRunner } from './cad-runner.js'
import { registerConnectorProxyRoutes } from './routes/connector-mcp-proxy.js'
import {
  createConnectorProxyRegistry,
  revokeAllConnectorGrants,
  type ConnectorProxyRegistry,
} from './connector-mcp-proxy.js'
import { registerSharedModelRoutes } from './routes/shared-models.js'
import {
  createSharedModelProxyRegistry,
  revokeAllSharedModelGrants,
  type SharedModelProxyRegistry,
} from './shared-models.js'
import { registerQuotaRoutes } from './routes/quota.js'
import { registerOutsideAccessRoutes } from './routes/outside-access.js'
import { registerTaskWebhookRoutes } from './routes/task-webhooks.js'
import { registerHubWorkspaceRoutes } from './routes/hub-workspaces.js'
import type { HubWorkspaceProvider } from './hub-workspaces.js'
import { registerSecurity } from './security.js'

export interface BuildAppOptions {
  /**
   * Fastify logger (default: off, so tests stay quiet). Turning it on
   * always gets the redacting request serializer (#41); there is no
   * way to ask for Fastify's default, which logs whole URLs.
   */
  logger?: boolean
  /** Where log lines go (tests capture them; production uses stdout). */
  loggerStream?: NodeJS.WritableStream
  /** Trust `X-Forwarded-*` (only useful behind a reverse proxy). */
  trustProxy?: boolean
  /**
   * Shared workspace provisioner override (default: a real
   * {@link OpenChamberProvisioner}). Tests pass one built on a fake command
   * runner so the real factory's provisioning/lifecycle wiring can be exercised
   * without docker or tailscale.
   */
  provisioner?: OpenChamberProvisioner
  /**
   * Shared Open Terminal provisioner override (default: a real
   * {@link OpenTerminalProvisioner}). Tests pass one built on a fake command
   * runner so the Open Terminal provisioning wiring can be exercised without
   * docker or tailscale.
   */
  openTerminalProvisioner?: OpenTerminalProvisioner
  /**
   * Instance-admin system routes options (`GET /api/admin/system`,
   * `POST /api/admin/system/pull`, `POST /api/admin/system/update`). Tests pass a
   * fake probe/pull runner for the same reason; production leaves it unset and
   * gets the real host commands. The update route recreates containers through
   * the same injected runner (so a fake also records `docker rm -f`/`docker run`)
   * unless a `provisioner` override is passed here.
   */
  system?: SystemRouteOptions
  /**
   * Desktop update-feed directory override (default: read from
   * `MOREHELM_UPDATES_DIR`; `null` disables the feed). Tests pass a
   * fixture directory here; production leaves it unset.
   */
  updatesDir?: string | null
  hubWorkspaces?: HubWorkspaceProvider | null
  /**
   * TLS credentials for built-in HTTPS (default: plain HTTP). Resolved by
   * the entry point from `TLS_CERT_FILE`/`TLS_KEY_FILE` (see src/tls.ts);
   * tests pass throwaway credentials generated at runtime. When set, the
   * instance serves HTTPS on the same port — the `tailscale serve` and
   * reverse-proxy setups keep plain HTTP and are unaffected.
   */
  tls?: { key: string | Buffer; cert: string | Buffer }
  /**
   * Start the scheduled-task scheduler (default: off). Only the real
   * entrypoint enables it — a hub process runs exactly one scheduler,
   * while tests drive `fireDueScheduledTasks` directly instead of
   * waiting on a timer.
   */
  scheduledTasksScheduler?: boolean
  /**
   * Start the offline-queue drain loop (default: off). Only the real
   * entrypoint enables it, for the same reason as the scheduled-task
   * scheduler: tests drive `drainQueuedPrompts` directly instead of
   * waiting on a timer.
   */
  offlineQueueScheduler?: boolean
  /**
   * How long an unfinished reply must go unwritten before this process
   * settles it (default 30 s; 0 for a database with a single owner).
   */
  interruptedRunStaleMs?: number
  /** Holds off sleep while a run is live (tests inject a recorder). */
  keepAwake?: KeepAwake
  /**
   * Optional live run registry override (tests inject a pre-populated or
   * inspectable registry; production leaves it unset).
   */
  runs?: RunRegistry
  /** Optional in-memory worktree setup status store override. */
  worktreeSetup?: WorktreeSetupStore
  /** Optional port-scanner runner/killer override (tests). */
  portScanner?: PortScannerOptions
  /** Optional injectable HTTP client for GitHub/GitLab SourceControlProvider (tests). */
  sourceControlHttp?: SourceControlHttpClient
  /** Optional injectable Tailscale CLI command runner for `/api/org/diagnostics` (tests). */
  tailscaleRunner?: TailscaleCommandRunner
  /** Optional managed remote-access tunnel supervisor override (tests). */
  remoteAccess?: RemoteAccessManager
  /** Auto-start enabled remote-access tunnel on hub boot (defaults to `!isTestEnvironment()`). */
  autoStartRemoteAccess?: boolean
  /**
   * Optional run-scoped computer-use capability registry override (tests).
   */
  computerUse?: ComputerUseRegistry
  /**
   * Optional Chrome browser-extension bridge registry override (tests).
   */
  browserBridge?: BrowserBridgeRegistry
  /** Optional command timeout override for Chrome browser-bridge tests (ms). */
  browserBridgeCommandTimeoutMs?: number
  /** Optional built-in Agent Browser service override (tests). */
  agentBrowser?: AgentBrowserService
  /** Optional built-in Agent Browser MCP grant registry override (tests). */
  agentBrowserMcp?: AgentBrowserMcpRegistry
  /** Optional run-scoped 3D CAD MCP registry override (tests). */
  cadMcp?: CadMcpRegistry
  /** Optional sandboxed 3D CAD runner override (tests). */
  cadRunner?: CadRunner
  /**
   * Optional run-scoped hub connector MCP proxy registry override (tests).
   */
  connectorProxy?: ConnectorProxyRegistry
  /** Optional injectable fetch for hub connector MCP proxy tests. */
  connectorFetchFn?: typeof fetch
  /** Optional run-scoped org-shared model proxy registry override (tests). */
  sharedModelProxy?: SharedModelProxyRegistry
  /** Optional warm ACP session pool override (tests). */
  acpSessionPool?: AcpSessionPool<AcpSession>
  /** Optional outbound reverse-tunnel node manager override (tests). */
  nodeTunnels?: NodeTunnelManager
  /** Optional injectable fetch for org-shared model proxy tests. */
  sharedModelFetchFn?: typeof fetch
  sharedModelTunnelClient?: import('./shared-models-tunnel.js').SharedModelTunnelClient
  /** Stands in for GitHub when skills are added from a link (tests); production fetches for real. */
  githubFetchFn?: typeof fetch
  /** Optional real-time collaborative artifact hub override (tests). */
  artifactCollab?: ArtifactCollabHub
  /** Stands in for the agent that writes commit messages (tests). */
  commitMessageRunner?: CommitMessageRunner
  /** Optional injectable `@ai` patch runner for collaborative artifact comment tests. */
  artifactAskAiRunner?: ArtifactAskAiRunner
  /** Optional WebSocket re-authorization cadence override for artifact collab tests (ms). */
  artifactCollabReauthMs?: number
  /**
   * Enforce server-side Terms of Use acceptance gate on authenticated `/api/*`
   * routes (#5). Defaults to `true` in production/dev and `false` in Vitest
   * (`!isTestEnvironment()`) so existing test suites need not accept terms
   * before every API call unless explicitly testing the legal gate.
   */
  enforceLegalAcceptance?: boolean
  /**
   * Start the periodic conversation retention scheduler (#32, default: off).
   * Enabled by the real entrypoint (`src/index.ts`).
   */
  conversationRetentionScheduler?: boolean
  /**
   * DNS resolver for fail-closed remote MCP revalidation in chat and
   * device delivery (#44). Tests inject a deterministic resolver;
   * production leaves it unset and resolves for real.
   */
  mcpDnsLookup?: DnsLookupFn
  /**
   * Start the periodic device-grant expiry sweeper (default: off).
   * Enabled by the real entrypoint (`src/index.ts`).
   */
  deviceGrantExpirySweeper?: boolean
  /**
   * Optional browser-tab closer override for grant teardown/retry (tests).
   */
  closeBrowserTab?: BrowserTabCloseFn
  /**
   * Observation-only route registration hook, installed immediately after
   * Fastify creation so synchronous health/install/update routes are seen as
   * well as deferred feature routes. The route-manifest test uses it; it
   * cannot change a route.
   */
  onRoute?: (route: RegisteredRoute) => void
}

/** The route facts {@link BuildAppOptions.onRoute} reports. */
export interface RegisteredRoute {
  method: string | string[]
  url: string
  websocket: boolean
}

/** Build the Fastify instance. Call `await app.ready()` or `app.listen()`. */
export function buildApp(db: Db, options: BuildAppOptions = {}): FastifyInstance {
  // Built-in TLS (src/tls.ts): the `https` option is only passed when
  // credentials are set, so the plain-HTTP instance keeps its usual type.
  // Fastify types an HTTPS instance as `FastifyInstance<https.Server>`,
  // which is not assignable to the plain `FastifyInstance` the rest of the
  // app uses — but the runtime API the app touches (listen/close/inject,
  // routes, hooks) is identical for HTTP and HTTPS, so the HTTPS instance is
  // typed as the plain one here. `http2: false` keeps Fastify on HTTP/1.1
  // (the `https` option alone would otherwise resolve to the HTTP/2
  // overload in Fastify's types).
  const app: FastifyInstance = options.tls
    ? (Fastify({
        logger: buildLoggerOptions(options.logger ?? false, options.loggerStream),
        trustProxy: options.trustProxy ?? false,
        https: options.tls,
        http2: false,
        // SSE streams and terminal sockets must not keep `app.close()` hanging.
        forceCloseConnections: true,
      }) as FastifyInstance)
    : Fastify({
        logger: buildLoggerOptions(options.logger ?? false, options.loggerStream),
        trustProxy: options.trustProxy ?? false,
        // SSE streams and terminal sockets must not keep `app.close()` hanging.
        forceCloseConnections: true,
      })

  if (options.onRoute) {
    const observe = options.onRoute
    app.addHook('onRoute', (route) => {
      observe({
        method: route.method as string | string[],
        url: route.url,
        websocket: (route as { websocket?: boolean }).websocket === true,
      })
    })
  }

  // Root hooks protect every feature route, including unsafe auth requests and
  // WebSocket handshakes (which @fastify/websocket dispatches through Fastify).
  // Headers also apply to redirects, static files, 404s, and error responses.
  registerSecurity(app)

  // The scheduled-task scheduler's stop function, when this app starts one
  // (set inside the route plugin below); the timer stops with the app.
  let stopScheduledTasks: (() => void) | null = null
  let stopOfflineQueue: (() => void) | null = null
  let stopConversationRetention: (() => void) | null = null
  let stopDeviceGrantSweeper: (() => void) | null = null
  // Set inside the route plugin below, where the run registry is created:
  // cancels every live run (bounded by the registry's grace) so a closing
  // hub — signal shutdown and Settings → Restart both end in app.close() —
  // does not leak the runs' device-side agent sessions. The schedulers
  // stop first so no new run can start while the live ones are cancelled.
  let cancelLiveRuns: (() => Promise<CancelAllResult>) | null = null
  let disposeEphemeralSessions: (() => Promise<number>) | null = null
  let stopArtifactCollab: (() => void) | null = null
  let stopBrowserBridge: (() => void) | null = null
  let stopAgentBrowser: (() => Promise<void>) | null = null
  let stopCadMcp: (() => void) | null = null
  let stopRemoteAccess: (() => Promise<void>) | null = null
  const acpSessionPool = options.acpSessionPool ?? createAcpSessionPool<AcpSession>()
  const nodeTunnels = options.nodeTunnels ?? createNodeTunnelManager()
  // A backlog persisted before the last shutdown (or crash) resumes
  // now, without waiting for a fresh audit event to nudge it (#70).
  void resumeSiemDelivery(db)
  registerLiveWorkShutdown(app, nodeTunnels, {
    stopSchedulers: () => {
      stopScheduledTasks?.()
      stopOfflineQueue?.()
    },
    cancelRuns: () => cancelLiveRuns?.(),
    disposeSessions: () => Promise.all([acpSessionPool.close(), disposeEphemeralSessions?.()]),
  })
  app.addHook('onClose', async () => {
    stopConversationRetention?.()
    stopDeviceGrantSweeper?.()
    stopArtifactCollab?.()
    stopBrowserBridge?.()
    if (stopAgentBrowser) await stopAgentBrowser().catch(() => undefined)
    if (stopRemoteAccess) await stopRemoteAccess().catch(() => undefined)
    nodeTunnels.disposeAll(1001, 'server shutdown')
    stopCadMcp?.()
    stopSiemDeliveryQueue(db)
    await acpSessionPool.close().catch(() => 0)
  })

  // Plugins first: the websocket plugin's onRoute hook must exist before the
  // terminal route is added, so feature routes live in a later-scoped plugin.
  void app.register(cookie)
  // Sized for the largest route; the tunnel enforces its own smaller frame limit.
  void app.register(websocket, { options: { maxPayload: MAX_ARTIFACT_COLLAB_FRAME_BYTES } })
  void app.register(rateLimit, {
    global: true,
    max: 10_000,
    timeWindow: 60_000,
    addHeadersOnExceeding: {
      'x-ratelimit-limit': false,
      'x-ratelimit-remaining': false,
      'x-ratelimit-reset': false,
    },
    errorResponseBuilder: () => new HttpError(429, RATE_LIMITED_ERROR),
  })

  // Production web surface: when a built SPA bundle is present, serve its files
  // from `/` and fall back to `index.html` for client-side routes (see
  // `registerErrorHandlers`). `wildcard: false` registers one route per bundle
  // file instead of a `/*` catch-all, so unknown `/api/...` paths still reach
  // the JSON 404 handler. Disabled in tests unless `WEB_DIST` is set explicitly.
  const webDist = resolveWebDist()
  if (webDist) {
    app.log.info({ webDist }, 'serving the built web UI')
    void app.register(staticPlugin, {
      root: webDist,
      prefix: '/',
      index: ['index.html'],
      wildcard: false,
      // The service worker script and the HTML shell must revalidate on
      // every load so a fresh deploy is noticed immediately (the worker's
      // update check and network-first navigations); Vite-hashed assets
      // keep the plugin defaults.
      setHeaders: (res, path) => {
        if (path.endsWith('/sw.js') || path.endsWith('/index.html')) {
          res.header('Cache-Control', 'no-cache')
        }
      },
    })
  }

  // One provisioner is shared by the workspace registry (which reports the
  // live `status` of provisioned rows via `docker inspect`) and the
  // provisioning/lifecycle routes (which run docker/tailscale). Tests inject a
  // provisioner built on a fake command runner through {@link BuildAppOptions}.
  const provisioner = options.provisioner ?? new OpenChamberProvisioner()
  const openTerminalProvisioner =
    options.openTerminalProvisioner ?? new OpenTerminalProvisioner()

  void app.register(async (instance) => {
    // Resolved once and passed to every surface that checks it (#66):
    // the HTTP hook, the run starter the schedulers use, computer-use
    // grants, and pairing claims. Letting each one re-derive the
    // default is how a test that turns the gate on would end up testing
    // only the hook.
    const enforceLegalAcceptance =
      options.enforceLegalAcceptance ?? legalAcceptanceEnforcedByDefault()
    if (enforceLegalAcceptance) {
      registerLegalAcceptanceGate(instance, db)
    }
    registerAuthRoutes(instance, db)
    registerAccountRoutes(instance, db)
    registerAuditRoutes(instance, db)
    // One run registry per hub process: chat registers live runs into it,
    // Mission Control reads it, notification approval actions answer
    // through it, and git routes consult it before mutating a shared checkout.
    const runs = options.runs ?? createRunRegistry()
    const gitLock = createGitCheckoutLock()
    const worktreeSetup = options.worktreeSetup ?? createWorktreeSetupStore()
    // Shared live-work teardown deps populated once `runs` and `ephemeral` exist below.
    const grantDeps: DeviceGrantDeps = {
      ...(options.closeBrowserTab ? { closeBrowserTab: options.closeBrowserTab } : {}),
    }
    registerCodeToolRoutes(instance, db, { runs, gitLock })
    registerGitRoutes(instance, db, {
      runs,
      gitLock,
      worktreeSetup,
      sourceControlHttp: options.sourceControlHttp,
    })
    registerPreviewRoutes(instance, db, { portScanner: options.portScanner })
    registerDeviceRoutes(instance, db, {
      enforceLegalAcceptance,
      grantDeps,
      gitLock,
      nodeTunnels,
      ...(options.mcpDnsLookup ? { mcpDnsLookup: options.mcpDnsLookup } : {}),
    })
    registerDeviceGrantRoutes(instance, db, grantDeps)
    registerWorkspaceRoutes(instance, db, { provisioner })
    registerProvisionRoutes(instance, db, { provisioner, openTerminalProvisioner })
    // Member administration registers further down, once the run registry
    // and the ephemeral sessions exist: removing a member has to cancel
    // their live work (#56), so those routes need both handles.
    // Instance-wide Settings → Instance (OIDC/SSO, audit retention, provisioning
    // image), restricted to the deployment's instance admin. It sits next to the
    // org-scoped member administration because both back the same Settings panel.
    registerSettingsRoutes(instance, db)
    const remoteAccess =
      options.remoteAccess ??
      createRemoteAccessManager(db, {
        ...(options.tailscaleRunner ? { tailscaleRunner: options.tailscaleRunner } : {}),
      })
    stopRemoteAccess = async () => {
      await remoteAccess.dispose()
    }
    registerRemoteAccessRoutes(instance, db, remoteAccess)
    if (options.autoStartRemoteAccess ?? !isTestEnvironment()) {
      void remoteAccess.startIfEnabled()
    }
    // Multi-admin seats / seat transfer for the same instance admin.
    registerInstanceAdminRoutes(instance, db)
    // Per-org OIDC defaults (owners/admins of the org).
    registerOrgOidcRoutes(instance, db)
    // Per-org device-registration policy (owners/admins of the org).
    registerOrgDeviceRegistrationRoutes(instance, db)
    registerDefaultModelRoutes(instance, db)
    // Instance-admin system status (version, host docker/tailscale availability,
    // effective provisioning image) and the on-demand `docker pull`.
    registerSystemRoutes(instance, db, options.system)
    const computerUse = options.computerUse ?? createComputerUseRegistry()
    const browserBridge = options.browserBridge ?? createBrowserBridgeRegistry()
    stopBrowserBridge = () => {
      browserBridge.revokeAll()
      revokeAllBrowserBridgeGrants()
    }
    const agentBrowser =
      options.agentBrowser ??
      createAgentBrowserService(
        options.mcpDnsLookup ? { lookup: options.mcpDnsLookup } : undefined,
      )
    const agentBrowserMcp = options.agentBrowserMcp ?? createAgentBrowserMcpRegistry()
    stopAgentBrowser = async () => {
      agentBrowserMcp.revokeAll()
      await agentBrowser.disposeAll()
    }
    const cadMcp = options.cadMcp ?? createCadMcpRegistry()
    const cadRunner = options.cadRunner ?? createCadRunner()
    stopCadMcp = () => {
      cadMcp.revokeAll()
      revokeAllCadMcpGrants()
    }
    const connectorProxy = options.connectorProxy ?? createConnectorProxyRegistry()
    const sharedModelProxy = options.sharedModelProxy ?? createSharedModelProxyRegistry()
    const artifactCollab = options.artifactCollab ?? createArtifactCollabHub()
    stopArtifactCollab = () => artifactCollab.disconnectAll()
    // Shared restore guard flipped by backup restore before draining live
    // work so no new chat/ephemeral runs or SSE streams can slip in mid-restore.
    let restoringBackup = false
    const isRestoringBackup = () => restoringBackup
    // Shared mutable SSE subscriber holder populated once `registerChatRoutes`
    // runs below so conversation unshare/delete immediately tear down live streams.
    const chatSubscribers: ConversationChatSubscribers = {}
    // Single shared quota reservation maps coordinate both standard and
    // ephemeral runs in this process (#12, #20, NEW-21).
    const activeOrgRuns = new Map<string, number>()
    const activeUserRuns = new Map<string, number>()
    let releaseConversationQueue: ((conversationId: string) => void) | undefined
    registerConversationRoutes(instance, db, {
      runs,
      chatSubscribers,
      acpSessionPool,
      worktreeSetup,
      onQueueReleased: (conversationId) => releaseConversationQueue?.(conversationId),
    })
    registerProjectRoutes(instance, db)
    registerPromptRoutes(instance, db)
    registerMemoryRoutes(instance, db)
    registerUserInstructionRoutes(instance, db)
    registerScreenshotHandoffRoutes(instance, db)
    registerTranscribeRoutes(instance, db)
    registerArtifactRoutes(instance, db, { collabHub: artifactCollab, cadRunner })
    registerCommitMessageRoute(instance, db, {
      activeOrgRuns,
      activeUserRuns,
      sharedModelProxy,
      isRestoring: isRestoringBackup,
      ...(options.mcpDnsLookup ? { mcpDnsLookup: options.mcpDnsLookup } : {}),
      ...(options.commitMessageRunner ? { runner: options.commitMessageRunner } : {}),
    })
    registerArtifactCollabRoutes(instance, db, {
      collabHub: artifactCollab,
      activeOrgRuns,
      activeUserRuns,
      sharedModelProxy,
      isRestoring: isRestoringBackup,
      ...(options.mcpDnsLookup ? { mcpDnsLookup: options.mcpDnsLookup } : {}),
      ...(options.artifactAskAiRunner ? { askAiRunner: options.artifactAskAiRunner } : {}),
      ...(options.artifactCollabReauthMs !== undefined
        ? { reauthIntervalMs: options.artifactCollabReauthMs }
        : {}),
    })
    registerSearchRoutes(instance, db)
    cancelLiveRuns = () => {
      runs.closing = true
      return runs.cancelAll()
    }
    const chatHandle = registerChatRoutes(instance, db, {
      runs,
      ...(options.keepAwake ? { keepAwake: options.keepAwake } : {}),
      computerUse,
      browserBridge,
      agentBrowser,
      agentBrowserMcp,
      cadMcp,
      ...(options.cadRunner ? { cadRunnerAvailable: true } : {}),
      connectorProxy,
      sharedModelProxy,
      activeOrgRuns,
      activeUserRuns,
      enforceLegalAcceptance,
      isRestoring: isRestoringBackup,
      acpSessionPool,
      nodeTunnels,
      ...(options.mcpDnsLookup ? { mcpDnsLookup: options.mcpDnsLookup } : {}),
    })
    // Replies a previous hub process was still writing (see interrupted-runs.ts).
    // Embedded PGlite has one owner, so boot settles everything; on a shared
    // Postgres a row is taken over only once its writer stops updating it.
    const staleMs = options.interruptedRunStaleMs ?? OPEN_RUN_STALE_MS
    const recover = () =>
      recoverInterruptedRuns(db, runs, staleMs).then(
        () => undefined,
        (err: unknown) => app.log.error({ err }, 'failed to recover interrupted replies'),
      )
    instance.addHook('onReady', recover)
    if (staleMs > 0) {
      const timer = setInterval(() => void recover(), 10_000)
      timer.unref()
      instance.addHook('onClose', async () => clearInterval(timer))
    }
    chatSubscribers.disconnectConversationUser = chatHandle.disconnectConversationUser
    chatSubscribers.disconnectConversation = chatHandle.disconnectConversation
    chatSubscribers.clearConversationAllowlist = chatHandle.clearConversationAllowlist
    const ephemeral = registerEphemeralRoutes(instance, db, {
      activeOrgRuns,
      activeUserRuns,
      sharedModelProxy,
      isRestoring: isRestoringBackup,
      ...(options.mcpDnsLookup ? { mcpDnsLookup: options.mcpDnsLookup } : {}),
    })
    disposeEphemeralSessions = ephemeral.disposeAllSessions
    grantDeps.runs = runs
    grantDeps.disposeEphemeralForUserOnDevice = ephemeral.disposeSessionsForUserOnDevice
    grantDeps.disposeAcpForUserOnDevice = (orgId, userId, deviceId) =>
      acpSessionPool.disposeForUserOnDevice(orgId, userId, deviceId)
    grantDeps.disposeAcpForDevice = (orgId, deviceId) =>
      acpSessionPool.disposeForDevice(orgId, deviceId)
    if (options.deviceGrantExpirySweeper) {
      const sweeper = startDeviceGrantExpirySweeper(db, grantDeps)
      stopDeviceGrantSweeper = sweeper.stop
    }
    // Backup routes register after the live runtime registries so a validated
    // restore can flip the restoring gate and drain all live runs, ephemeral
    // sessions, grants, SSE subscribers, and replay buffers before mutating DB.
    const hubWorkspaces = registerHubWorkspaceRoutes(instance, db, options.hubWorkspaces)
    registerBackupRoutes(instance, db, {
      isRestoring: isRestoringBackup,
      beforeRestore: async () => {
        restoringBackup = true
        computerUse.revokeAll('revoked')
        browserBridge.revokeAll()
        revokeAllBrowserBridgeGrants()
        agentBrowserMcp.revokeAll()
        await agentBrowser.closeAllSessions('backup restore').catch(() => undefined)
        await remoteAccess.stop().catch(() => undefined)
        cadMcp.revokeAll()
        revokeAllCadMcpGrants()
        revokeAllConnectorGrants()
        revokeAllSharedModelGrants()
        revokeAllWebSearchGrants()
        invalidateInFlightOAuthRefreshes()
        chatHandle.clearAllAllowlists()
        chatHandle.disconnectAllSubscribers()
        chatHandle.clearRecent()
        artifactCollab.disconnectAll()
        await drainThenDisconnect({
          work: () => Promise.allSettled([
            runs.cancelAll(), ephemeral.disposeAllSessions(), acpSessionPool.disposeAll(),
            getSharedHostedMcpManager(db).disposeAll(), hubWorkspaces?.stopAll() ?? Promise.resolve(),
          ]),
          disconnect: () => nodeTunnels.closeAllConnections(1001, 'backup restore'),
        })
        // Runs finishing during drain may re-populate recent buffers or pool; clear again.
        artifactCollab.disconnectAll()
        computerUse.revokeAll('revoked')
        browserBridge.revokeAll()
        revokeAllBrowserBridgeGrants()
        agentBrowserMcp.revokeAll()
        await agentBrowser.closeAllSessions('backup restore').catch(() => undefined)
        await remoteAccess.stop().catch(() => undefined)
        cadMcp.revokeAll()
        revokeAllCadMcpGrants()
        revokeAllConnectorGrants()
        revokeAllSharedModelGrants()
        revokeAllWebSearchGrants()
        invalidateInFlightOAuthRefreshes()
        chatHandle.clearAllAllowlists()
        chatHandle.disconnectAllSubscribers()
        chatHandle.clearRecent()
        clearPlanUsageCache()
        await drainThenDisconnect({
          work: () => acpSessionPool.disposeAll(),
          disconnect: () => nodeTunnels.closeAllConnections(1001, 'backup restore'),
        })
        await Promise.allSettled([getSharedHostedMcpManager(db).disposeAll(), hubWorkspaces?.stopAll() ?? Promise.resolve()])
      },
      afterRestore: () => {
        restoringBackup = false
      },
    })
    // One shared offboarding hook for manual removal, recovery holds, and SCIM
    // deprovisioning (#56): the same run registry chat registers into, the
    // ephemeral sessions' disposal path, warm ACP session pool, and live chat SSE teardown.
    const memberOffboarding = {
      runs,
      acpSessionPool,
      clearUserAllowlists: chatHandle.clearOrgUserAllowlists,
      evictHostedMcpForUser: (orgId: string, userId: string) =>
        getSharedHostedMcpManager(db).evictUser(orgId, userId),
      disconnectNodeTunnelsForUser: (orgId: string, userId: string) =>
        nodeTunnels.disconnectUser(orgId, userId, 4003, 'member offboarded'),
      ephemeral: {
        disposeSessionsForUser: async (orgId: string, userId: string) => {
          chatHandle.disconnectOrgUser(orgId, userId)
          artifactCollab.disconnectOrgUser(orgId, userId)
          await agentBrowser.closeSessionsForUser(orgId, userId).catch(() => 0)
          await hubWorkspaces?.stopUser(orgId, userId).catch(() => undefined) // files stay: a reset runs this too
          return ephemeral.disposeSessionsForUser(orgId, userId)
        },
        disposeSessionsForUserOnDevice: ephemeral.disposeSessionsForUserOnDevice,
      },
    }
    registerMemberRoutes(instance, db, memberOffboarding)
    // Checkpoints share the run registry so a rewind can refuse while a
    // run is live on the conversation (see routes/checkpoints.ts).
    registerCheckpointRoutes(instance, db, { runs, acpSessionPool })
    // Scheduled tasks fire through the chat routes' own run starter, so a
    // scheduled prompt is indistinguishable from an interactive one once
    // it starts (quota, health gate, registry, notifications).
    registerScheduledTaskRoutes(instance, db, { startRun: chatHandle.startRun, runs })
    // Outside automation (docs/automation.md): off until a user creates a
    // token or a webhook. Both go through the same run starter.
    registerOutsideAccessRoutes(instance, db, { startRun: chatHandle.startRun, runs, enforceLegalAcceptance })
    registerTaskWebhookRoutes(instance, db, { startRun: chatHandle.startRun, runs })
    registerResearchRoutes(instance, db, { startRun: chatHandle.startRun, runs })
    registerActivityRoutes(instance, db, runs)
    registerNotificationRoutes(instance, db, runs)
    if (options.scheduledTasksScheduler) {
      stopScheduledTasks = startScheduledTaskScheduler(db, {
        startRun: chatHandle.startRun,
        runs,
      })
    }
    // Offline queue: the list/edit/reorder/hold/cancel routes are always
    // registered; the drain loop that starts queued prompts when a device
    // recovers runs only when enabled (the real entrypoint), through the same
    // chat run starter + registry the scheduled tasks use.
    releaseConversationQueue = (conversationId: string) => {
      void drainQueuedPrompts(db, { startRun: chatHandle.startRun, runs }, new Date(), conversationId).catch(
        (err: unknown) => instance.log.error({ err }, 'failed to drain released conversation queue'),
      )
    }
    registerOfflineQueueRoutes(instance, db, { startRun: chatHandle.startRun, runs })
    if (options.offlineQueueScheduler) {
      stopOfflineQueue = startOfflineQueueScheduler(db, {
        startRun: chatHandle.startRun,
        runs,
      })
    }
    registerAttachmentRoutes(instance, db)
    registerProviderRoutes(instance, db, { acpSessionPool })
    registerLocalProviderRoutes(instance, db, { acpSessionPool })
    registerSharedModelRoutes(instance, db, sharedModelProxy, {
      enforceLegalAcceptance,
      nodeTunnels,
      ...(options.sharedModelFetchFn ? { fetchFn: options.sharedModelFetchFn } : {}),
      ...(options.sharedModelTunnelClient ? { tunnelClient: options.sharedModelTunnelClient } : {}),
      ...(options.mcpDnsLookup ? { lookup: options.mcpDnsLookup } : {}),
    })
    registerMcpRoutes(instance, db, {
      ...(options.mcpDnsLookup ? { mcpDnsLookup: options.mcpDnsLookup } : {}),
      acpSessionPool,
    })
    registerOrgSkillRoutes(instance, db)
    registerOrgImportRoutes(instance, db, { fetchFn: options.githubFetchFn })
    registerOrgGovernanceRoutes(instance, db, { runs, acpSessionPool })
    if (options.conversationRetentionScheduler) {
      stopConversationRetention = startConversationRetentionScheduler(db, { runs })
    }
    registerLegalRoutes(instance, db)
    registerScimRoutes(instance, db, memberOffboarding)
    registerTotpRoutes(instance, db)
    registerDiagnosticsRoutes(instance, db, { tailscaleRunner: options.tailscaleRunner })
    registerTerminalRoutes(instance, db)
    registerBrowserRoutes(instance, db)
    registerAgentBrowserRoutes(instance, db, agentBrowser, agentBrowserMcp, {
      enforceLegalAcceptance,
    })
    registerDesktopRoutes(instance, db)
    registerComputerUseRoutes(instance, db, computerUse, { enforceLegalAcceptance })
    registerBrowserBridgeRoutes(instance, db, browserBridge, {
      enforceLegalAcceptance,
      acpSessionPool,
      ...(options.browserBridgeCommandTimeoutMs !== undefined
        ? { commandTimeoutMs: options.browserBridgeCommandTimeoutMs }
        : {}),
    })
    registerCadRoutes(instance, db, cadMcp, {
      cadRunner,
      enforceLegalAcceptance,
      collabHub: artifactCollab,
    })
    registerConnectorProxyRoutes(instance, db, connectorProxy, {
      enforceLegalAcceptance,
      ...(options.connectorFetchFn ? { fetchFn: options.connectorFetchFn } : {}),
      ...(options.mcpDnsLookup ? { lookup: options.mcpDnsLookup } : {}),
    })
    // The live desktop stream is a WebSocket route, so it must be registered
    // after `@fastify/websocket` (above) and after the screenshot/action desktop
    // proxy (one route per path; the stream adds only its own `/desktop/stream`).
    registerDesktopStreamRoutes(instance, db)
    registerNodeTunnelRoutes(instance, db, {
      nodeTunnels,
      enforceLegalAcceptance,
      isRestoring: isRestoringBackup,
      disposeAcpForDevice: (orgId, deviceId) => acpSessionPool.disposeForDevice(orgId, deviceId),
    })
    registerUsageRoutes(instance, db)
    registerContextInspectorRoutes(instance, db)
    registerActivepiecesRoutes(instance, db)
    registerOAuthConnectorRoutes(instance, db, {
      acpSessionPool,
      isRestoring: isRestoringBackup,
    })
    registerToolSearchRoutes(instance, db)
    registerMcpImportRoutes(instance, db)
    registerWebSearchRoutes(instance, db, { enforceLegalAcceptance })
    registerPendingSlicesRoutes(instance, db, { acpSessionPool })
    registerQuotaRoutes(instance, db)
    registerOpsHealthRoutes(instance, db, { runs, nodeTunnels })
  })

  registerHealthRoutes(app)
  registerInstallScriptRoutes(app)
  registerUpdateFeedRoutes(app, { updatesDir: options.updatesDir })
  registerErrorHandlers(app, webDist !== null)
  return app
}

/**
 * Where the built web bundle lives when `WEB_DIST` is not set: resolved from
 * this module (`apps/server/src/app.ts` → `apps/web/dist`) rather than the
 * working directory, because npm workspace scripts and the Docker image both
 * run with a different cwd than the repo root.
 */
const DEFAULT_WEB_DIST = fileURLToPath(new URL('../../web/dist', import.meta.url))

/**
 * Directory to serve as the SPA, or `null` to stay API-only.
 *
 * `WEB_DIST` (absolute, or relative to the cwd) always wins and is the only way
 * to opt in under a test runner; otherwise `apps/web/dist` is served whenever
 * it contains an `index.html`. A fresh checkout without a web build, and the
 * Vitest suite (Vitest sets `NODE_ENV=test`/`VITEST`), therefore keep the
 * API-only JSON 404 contract.
 */
function resolveWebDist(): string | null {
  const configured = process.env.WEB_DIST?.trim()
  const root = configured ? resolve(configured) : DEFAULT_WEB_DIST
  if (!existsSync(join(root, 'index.html'))) {
    if (configured) {
      process.emitWarning(`WEB_DIST does not contain index.html: ${root}`)
    }
    return null
  }
  if (!configured && isTestEnvironment()) return null
  return root
}

/** True when the process is a Vitest worker (see `resolveWebDist`). */
function isTestEnvironment(): boolean {
  return process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST)
}

/** Liveness probe (also handy while poking at the dev server). */
function registerHealthRoutes(app: FastifyInstance): void {
  const handler = async (_request: FastifyRequest, reply: FastifyReply) =>
    reply.send({
      ok: true,
      status: 'ok',
      name: 'morehelm',
      uptime: Math.round(process.uptime()),
    })
  app.get('/health', handler)
  app.get('/api/health', handler)
}

/**
 * The closed list of install assets the hub serves, route by route.
 *
 * This is deliberately a literal list rather than a directory listing or a
 * `:file` parameter: `scripts/install/` also holds files with no business
 * being public, and a parameter would need traversal checks to stay safe,
 * where a list simply cannot name anything else. Adding an asset means
 * adding a line here — and the guard in
 * `test/docker-runtime-assets.test.ts` derives its Dockerfile assertions
 * from this list, so a new asset that the image doesn't ship fails there
 * instead of 404ing on someone's new machine.
 *
 * `windows-task.ps1` is absent on purpose. The Windows installer clones the
 * source and points its Scheduled Tasks at the launcher inside that
 * checkout, so the file already arrives by the only route that can use it;
 * serving it would add a public executable with no consumer.
 */
export const INSTALL_ASSETS = [
  { route: '/install.sh', file: 'install.sh' },
  { route: '/install.ps1', file: 'install.ps1' },
  { route: '/install/launchd.plist.template', file: 'launchd.plist.template' },
  { route: '/install/systemd.service.template', file: 'systemd.service.template' },
  { route: '/install/node-tunnel.mjs', file: 'node-tunnel.mjs' },
  { route: '/install/morehelm-node.sh', file: 'morehelm-node.sh' },
] as const

type InstallAssetFile = (typeof INSTALL_ASSETS)[number]['file']
const installAssetCache = new Map<string, string>()

/** Read one install asset from the repo layout, if this deployment has it. */
async function readInstallAsset(file: InstallAssetFile): Promise<string | null> {
  const cached = installAssetCache.get(file)
  if (cached !== undefined) return cached
  for (const relative of ['../../../scripts/install/', '../../scripts/install/']) {
    try {
      const content = await readFile(new URL(relative + file, import.meta.url), 'utf8')
      installAssetCache.set(file, content)
      return content
    } catch {
      // Not in this layout; try the next candidate.
    }
  }
  return null
}

/**
 * Serve the node installers and their service templates from the hub itself,
 * so the Devices pairing wizard's macOS/Linux one-liner needs nothing but
 * curl on the new machine — no repo clone, no GitHub auth. Windows still
 * needs `git` either way, because `install.ps1` clones the source
 * in node mode too; the hub serving the script only saves fetching it by hand.
 *
 * The templates matter as much as the script. `curl <hub>/install.sh | bash`
 * runs with no checkout next to it, and node mode doesn't clone source, so
 * the installer used to reach service setup and die unless the machine
 * happened to carry an authenticated `gh` that could fetch two template
 * files from GitHub. Now the hub it was told about serves them, and
 * `gh` is only the fallback for a hub too old to know these routes.
 *
 * The Docker image ships `scripts/install/` for exactly this reason (it
 * didn't once, which 404'd the wizard in the primary deployment). A layout
 * that still lacks the files answers 404 in plain text rather than falling
 * through to the SPA shell, because a piped installer has to be able to tell
 * "not here" apart from a page of HTML.
 */
function registerInstallScriptRoutes(app: FastifyInstance): void {
  for (const { route, file } of INSTALL_ASSETS) {
    app.get(route, async (_request: FastifyRequest, reply: FastifyReply) => {
      const content = await readInstallAsset(file)
      if (content === null) {
        return reply
          .code(404)
          .type('text/plain; charset=utf-8')
          .send('install asset not available in this deployment\n')
      }
      return reply
        .type('text/plain; charset=utf-8')
        .header('cache-control', 'no-cache')
        .send(content)
    })
  }
  // Anything else under /install/ is a plain 404, not the SPA shell. Without
  // this, a newer installer asking this hub for an asset it doesn't have gets
  // index.html with a 200 -- the installer checks for exactly that and refuses
  // it, but it shouldn't have to, and a person curling the URL deserves the
  // honest answer too.
  app.get('/install/*', async (_request: FastifyRequest, reply: FastifyReply) =>
    reply
      .code(404)
      .type('text/plain; charset=utf-8')
      .send('install asset not available in this deployment\n'),
  )
}

/**
 * Shared JSON error shape: `{ error: string }` (see shared ApiError).
 *
 * With `serveSpa`, a GET outside `/api` that matched no route (or no file in
 * the bundle) is answered with `index.html`, so deep links like `/chat/42`
 * work when the SPA is served from Fastify. `/api` paths keep the JSON 404,
 * and so does everything else when no bundle is served (tests, API-only runs).
 */
function registerErrorHandlers(app: FastifyInstance, serveSpa = false): void {
  app.setErrorHandler((error: FastifyError, request: FastifyRequest, reply: FastifyReply) => {
    if (error instanceof HttpError) {
      return reply.code(error.statusCode).send({ error: error.message })
    }
    const statusCode =
      typeof error.statusCode === 'number' && error.statusCode >= 400 ? error.statusCode : 500
    if (statusCode >= 500) request.log.error(error)
    return reply.code(statusCode).send({
      error: statusCode >= 500 ? 'internal server error' : error.message,
    })
  })

  app.setNotFoundHandler((request: FastifyRequest, reply: FastifyReply) => {
    if (serveSpa && isSpaRoute(request)) return reply.sendFile('index.html')
    return reply.code(404).send({ error: `not found: ${request.method} ${request.url}` })
  })
}

const STATIC_ASSET_EXT_RE =
  /\.(?:js|mjs|cjs|css|map|json|webmanifest|png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|wasm)$/i

/**
 * True for a client-side route the SPA should render: a GET outside `/api`
 * (`/api` itself included) and outside static asset paths/extensions so a
 * missing hashed Vite bundle returns 404 instead of `200 text/html` (which
 * would poison browser/SW caches and leave clients on a blank screen).
 * Query strings and hashes are not part of the path.
 */
function isSpaRoute(request: FastifyRequest): boolean {
  if (request.method !== 'GET') return false
  const raw = (request.raw.url ?? '/').split('?')[0] ?? '/'
  // The router decodes before it matches, so this has to as well:
  // `/%61pi/whatever` is an API miss and deserves the JSON 404, not
  // the SPA shell. A malformed escape reads as written.
  let pathname = raw
  try {
    pathname = decodeURIComponent(raw)
  } catch {
    /* compared as written */
  }
  if (pathname === '/api' || pathname.startsWith('/api/')) return false
  if (pathname === '/assets' || pathname.startsWith('/assets/')) return false
  if (pathname === '/icons' || pathname.startsWith('/icons/')) return false
  if (pathname === '/updates' || pathname.startsWith('/updates/')) return false
  if (STATIC_ASSET_EXT_RE.test(pathname)) return false
  return true
}

/**
 * `GET /api/usage?conversationId=` — org-scoped aggregate of `usage_events`.
 * With `conversationId`, the conversation must belong to the session's org
 * (404 otherwise, so another org's conversation is indistinguishable from a
 * missing one); the aggregate query still filters on `org_id`.
 *
 * Context isn't in the aggregate, on purpose. Tokens and durations add
 * up across runs; a context reading is the level one run ended at, and
 * summing levels produced a number that grew with every run and meant
 * nothing at any point. The response keeps `contextUsed: 0` for shape
 * compatibility, and the real reading lives on the conversation
 * context route below, where it can be the latest run's rather than
 * everybody's.
 */
export function registerUsageRoutes(app: FastifyInstance, db: Db): void {
  app.get('/api/usage', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const conversationId = conversationIdQuery(request.query)

      if (conversationId) {
        await requireVisibleConversationRow(db, session.org.id, session.user.id, conversationId)
      }

      const filter = conversationId ? 'org_id = $1 AND conversation_id = $2' : 'org_id = $1'
      const params = conversationId ? [session.org.id, conversationId] : [session.org.id]
      const row = await db.get<UsageRow>(
        `SELECT COALESCE(SUM(input_tokens), 0)       AS input_tokens,
                COALESCE(SUM(output_tokens), 0)      AS output_tokens,
                COALESCE(SUM(cache_read_tokens), 0)  AS cache_read_tokens,
                COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
                COALESCE(SUM(duration_ms), 0)        AS duration_ms,
                COALESCE(SUM(ttft_ms), 0)            AS ttft_ms
           FROM usage_events
          WHERE ${filter}`,
        params,
      )

      return reply.send(rowToUsage(row))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  /**
   * `GET /api/conversations/:id/context` — what the last recorded run
   * in this conversation reported about its context.
   *
   * A run, not a conversation: every run is a fresh agent session and
   * the hub never replays the transcript into it, so this is the size
   * the last piece of work reached, which is what a model switch has
   * to be judged against. The latest row wins even when it reported
   * no context, because quietly serving an older run's reading as the
   * current one would be exactly the kind of stale fact this slice
   * exists to remove. Unknowns are nulls, including the stored
   * `context_used: 0` that means the agent never said.
   *
   * Visibility is the conversation's own gate, so a sharee reading the
   * transcript can read its meter, and a stranger gets the same 404 as
   * for a conversation that doesn't exist.
   */
  app.get('/api/conversations/:id/context', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const conversation = await requireVisibleConversationRow(
        db,
        session.org.id,
        session.user.id,
        conversationIdParam(request),
      )
      const row = await db.get<{
        context_used: number
        context_size: number | null
        model: string | null
        created_at: string
      }>(
        `SELECT context_used, context_size, model, created_at
           FROM usage_events
          WHERE org_id = $1 AND conversation_id = $2
          ORDER BY created_at DESC, ctid DESC
          LIMIT 1`,
        [session.org.id, conversation.id],
      )
      const body: ConversationContext = row
        ? {
            used: Number(row.context_used) > 0 ? Number(row.context_used) : null,
            // Also here, because older versions stored OpenCode's stand-in size.
            size: reportedContextSize(Number(row.context_size) || null, row.model),
            model: row.model,
            recordedAt: row.created_at,
          }
        : { used: null, size: null, model: null, recordedAt: null }
      return reply.send(body)
    } catch (err) {
      return sendError(reply, err)
    }
  })
}

interface UsageRow {
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  duration_ms: number
  ttft_ms: number
}

function rowToUsage(row: UsageRow | undefined): Usage {
  return {
    inputTokens: Number(row?.input_tokens ?? 0),
    outputTokens: Number(row?.output_tokens ?? 0),
    cacheReadTokens: Number(row?.cache_read_tokens ?? 0),
    cacheWriteTokens: Number(row?.cache_write_tokens ?? 0),
    // Never summed: see registerUsageRoutes. 0 here means "not an aggregate".
    contextUsed: 0,
    durationMs: Number(row?.duration_ms ?? 0),
    ttftMs: Number(row?.ttft_ms ?? 0),
  }
}

function conversationIdQuery(query: unknown): string | null {
  if (query === null || typeof query !== 'object' || Array.isArray(query)) return null
  const value = (query as Record<string, unknown>).conversationId
  return typeof value === 'string' && value.length > 0 ? value : null
}
