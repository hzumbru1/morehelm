/**
 * Workspace registry routes: org-scoped list of reachable OpenChamber,
 * Open Terminal and remote-desktop instances.
 *
 * A workspace row names a *link target* only: `name`, `kind`
 * (`openchamber` | `open-terminal` | `remote-desktop`) and a public/proxied
 * `url`. Credentials are never part of this resource — a URL carrying userinfo
 * (`user:pass@host`) or a credential-looking query key is rejected with a
 * `400` rather than stored.
 *
 * A `remote-desktop` row is a desktop link managed from the panel instead of
 * only via device panes: it optionally points at one of the org's devices
 * (`device_id`), and the panel opens that device's live desktop pane for it;
 * without a device it is a plain link to a remote-desktop URL (e.g. a VNC web
 * client). Only Overseeker-provisioned OpenChamber rows support the one-click
 * sign-in hand-off; `remote-desktop` rows open like any external link.
 *
 * Visibility and rights (the org always comes from the session, never from the
 * request, so one org can never read or change another org's rows):
 *
 *   GET    /api/workspaces      any member: org-shared rows (`owner_user_id`
 *                               NULL) plus the caller's own user-scoped rows;
 *                               owners/admins see every row in the org.
 *   POST   /api/workspaces/:id/open-token
 *                               any member who can see the row: mint the
 *                               signed, single-use hand-off token the open
 *                               route requires (see src/handoff-tokens.ts).
 *                               A normal unsafe request, so the CSRF token
 *                               and same-origin guard apply — a cross-site
 *                               page cannot mint one. Replies
 *                               `{ token, openUrl, expiresAt }`; the token
 *                               lives 60 s and is bound to the workspace,
 *                               the user and the session. Per-session rate
 *                               limited, like the open route.
 *   GET    /api/workspaces/:id/open
 *                               any member who can see the row, presenting
 *                               a valid hand-off token (`?hand-off=<token>`,
 *                               minted by the open-token route): one-click
 *                               sign-in into an Overseeker-provisioned
 *                               OpenChamber. The token is verified and
 *                               consumed before anything else happens, so
 *                               a tokenless request — e.g. a cross-site
 *                               navigation — never reaches the login.
 *                               Decrypts the sealed UI password
 *                               (`workspaces.secret_ciphertext`, see settings.ts),
 *                               POSTs it to the instance's loopback
 *                               `/auth/session`, copies the returned
 *                               `oc_ui_session*` value into a browser cookie
 *                               (named for the public HTTPS port, because
 *                               cookies are host-scoped, not port-scoped) and
 *                               302-redirects to `workspace.url`. Before the
 *                               login it waits for the instance to answer on
 *                               loopback (bounded, see
 *                               `OPENCHAMBER_OPEN_READINESS_TIMEOUT_MS`), so
 *                               an Open in the first seconds after a recreate
 *                               or restart works instead of transiently
 *                               failing with a 502; when the wait times out
 *                               the answer is a 502 naming the wait
 *                               (`workspace_not_ready`). External add-by-URL
 *                               links and rows without a stored credential
 *                               are a `409`; a failed login is `502`.
 *                               Audited as `workspace.open` — never with the
 *                               password, ciphertext or session token.
 *   POST   /api/workspaces      owners/admins only. Body
 *                               `{ name, kind, url, scope }` where `scope` is
 *                               `org` (owner NULL, default) or `user` (owner =
 *                               the creating user). A `remote-desktop` row may
 *                               also carry `deviceId` (one of the org's
 *                               devices, for opening its desktop pane).
 *   PUT    /api/workspaces/:id  owners/admins, or the workspace's owner. Body
 *                               `{ name?, url? }` (no kind/scope changes).
 *   DELETE /api/workspaces/:id  same permission rule as PUT.
 *
 * Unknown ids — including ids that belong to another org — are a `404`, so the
 * routes never confirm the existence of another tenant's workspace. Create,
 * update, delete and open are audited as `workspace.create` / `workspace.update`
 * / `workspace.delete` / `workspace.open` with the workspace as the target.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Role, SessionUser } from '@overseeker/shared'
import type { Db } from '../db.js'
import { newId, nowIso } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { hashSessionToken } from '../auth.js'
import {
  HANDOFF_TOKEN_QUERY_PARAM,
  HANDOFF_TOKEN_TTL_MS,
  consumeHandoffToken,
  mintHandoffToken,
  verifyHandoffToken,
} from '../handoff-tokens.js'
import { FixedWindowRateLimiter, RATE_LIMITED_ERROR } from '../rate-limit.js'
import { loadDeviceForUse } from '../device-access.js'
import { decryptWorkspaceSecret } from '../settings.js'
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  HttpError,
  NotFoundError,
  isSessionCookieSecure,
  readSessionToken,
  requireSession,
  sendError,
} from '../tenancy.js'
import {
  defaultOpenChamberReadinessProbe,
  type ContainerStatus,
  type OpenChamberProvisioner,
  type OpenChamberReadinessProbe,
  type OpenChamberSleep,
} from '../openchamber-provisioner.js'

/** Kinds of workspace link the app can register. */
export type WorkspaceKind = 'openchamber' | 'open-terminal' | 'remote-desktop'

/** Who a workspace is shared with: the whole org, or just its creator. */
export type WorkspaceScope = 'org' | 'user'

/** A workspace as returned by the API (camelCase; no credentials ever). */
export interface Workspace {
  id: string
  orgId: string
  /** Owning user for a user-scoped row, `null` for an org-shared row. */
  ownerUserId: string | null
  name: string
  kind: WorkspaceKind
  url: string
  /**
   * Device a `remote-desktop` link (or a provisioned `open-terminal` row)
   * points at, for opening the device's live desktop pane. `null` for
   * OpenChamber links and for remote-desktop links without a device.
   */
  deviceId: string | null
  createdBy: string
  createdAt: string
  /**
   * Docker container Overseeker manages for a provisioned workspace, or `null`
   * for an external add-by-URL link.
   */
  containerName: string | null
  /** Loopback HTTP port of a provisioned container, `null` otherwise. */
  httpPort: number | null
  /** Tailscale HTTPS port of a provisioned container, `null` otherwise. */
  httpsPort: number | null
  /** True when Overseeker provisioned the instance (i.e. `containerName` is set). */
  provisioned: boolean
  /**
   * Live container status for provisioned rows (`unknown` for external links
   * or when docker cannot be reached).
   */
  status: ContainerStatus
}

/** Status values a workspace row can report (`unknown` for external links). */
export type WorkspaceStatus = ContainerStatus

/** Raw `workspaces` row (snake_case columns, see db.ts). */
export interface WorkspaceRow {
  id: string
  org_id: string
  owner_user_id: string | null
  name: string
  kind: WorkspaceKind
  url: string
  device_id: string | null
  container_name: string | null
  http_port: number | null
  https_port: number | null
  created_by: string
  created_at: string
}

/** Every kind the registry accepts (the DB CHECK constraint mirrors this). */
export const WORKSPACE_KINDS: readonly WorkspaceKind[] = [
  'openchamber',
  'open-terminal',
  'remote-desktop',
]

/** Longest accepted workspace name (matches the device-name limit). */
export const MAX_WORKSPACE_NAME_LENGTH = 120

/** Longest accepted workspace URL. */
export const MAX_WORKSPACE_URL_LENGTH = 2048

/* ------------------------------------------------------------------------- */
/* One-click OpenChamber hand-off                                            */
/* ------------------------------------------------------------------------- */

/**
 * Prefix of OpenChamber's UI session cookie. OpenChamber names it
 * `oc_ui_session` when its request Host carries no port and
 * `oc_ui_session_<port>` when it does; the hand-off extracts whichever variant
 * the instance returned and re-issues it under the name the browser will send
 * to the workspace URL (cookies are host-scoped, not port-scoped).
 */
export const OPENCHAMBER_SESSION_COOKIE_PREFIX = 'oc_ui_session'

/** Browser-side lifetime of the hand-off cookie: 12 hours. */
export const OPENCHAMBER_SESSION_MAX_AGE_SECONDS = 43_200

/**
 * Timeout for the loopback login POST to OpenChamber.
 */
export const OPENCHAMBER_LOGIN_TIMEOUT_MS = 10_000

/**
 * How long `GET /api/workspaces/:id/open` waits for a (re)created container
 * to answer on loopback before giving up with a 502. 30 s covers a cold
 * OpenChamber start after a recreate/restart without leaving a browser
 * navigation hanging indefinitely.
 */
export const OPENCHAMBER_OPEN_READINESS_TIMEOUT_MS = 30_000

/** Delay between readiness attempts while the open wait still has budget. */
export const OPENCHAMBER_OPEN_READINESS_POLL_INTERVAL_MS = 500

/** What the open route sends to OpenChamber's `POST /auth/session`. */
export interface OpenChamberLoginInput {
  /** `http://127.0.0.1:<httpPort>/auth/session`. */
  url: string
  /** Decrypted UI password; lives only for this call. */
  password: string
}

/** OpenChamber's answer to the login POST (only what the hand-off needs). */
export interface OpenChamberLoginResult {
  /** True for a 2xx response. */
  ok: boolean
  /** HTTP status of the login response (for the 502 message). */
  status: number
  /** Raw `Set-Cookie` header values returned by the instance. */
  setCookies: readonly string[]
}

/** Injectable OpenChamber login client (real `fetch` in production, fake in tests). */
export type OpenChamberLogin = (input: OpenChamberLoginInput) => Promise<OpenChamberLoginResult>

/**
 * Build the default login client: `POST <url>` with `{"password": …}` as JSON,
 * no redirect following and a 10 s timeout. The response body is deliberately
 * not read — only the status and `Set-Cookie` matter, so a verbose/leaky error
 * body can never reach Overseeker's response, logs or audit.
 */
export function createOpenChamberLogin(
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = OPENCHAMBER_LOGIN_TIMEOUT_MS,
): OpenChamberLogin {
  return async ({ url, password }) => {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ password }),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
    return {
      ok: response.ok,
      status: response.status,
      setCookies: readSetCookieHeaders(response.headers),
    }
  }
}

/** Status codes the open route can answer (`401`/`404`/`409`/`502`). */
export type WorkspaceOpenErrorCode =
  | 'workspace_not_managed'
  | 'workspace_sso_unavailable'

/**
 * `409` from the open route: the row exists and is visible, but it cannot be
 * opened this way (external link, no stored credential, undecryptable
 * ciphertext). `code` is what a browser navigation is redirected with.
 */
export class WorkspaceHandoffError extends ConflictError {
  readonly code: WorkspaceOpenErrorCode

  constructor(code: WorkspaceOpenErrorCode, message: string) {
    super(message)
    this.name = 'WorkspaceHandoffError'
    this.code = code
  }
}

/**
 * `502` from the open route when the instance did not become ready within
 * {@link OPENCHAMBER_OPEN_READINESS_TIMEOUT_MS}. `code` is what a browser
 * navigation is redirected with (`/?open_error=workspace_not_ready`), so the
 * panel can tell the user the workspace is still starting rather than that
 * the sign-in failed.
 */
export class WorkspaceNotReadyError extends HttpError {
  readonly code = 'workspace_not_ready' as const

  constructor() {
    super(
      502,
      'the OpenChamber instance is still starting; wait a few seconds and open it again',
    )
    this.name = 'WorkspaceNotReadyError'
  }
}

/** Default per-session hand-off budget (mint and open endpoints alike). */
export const HANDOFF_RATE_LIMIT_MAX = 10

/** Default hand-off rate-limit window: five minutes. */
export const HANDOFF_RATE_LIMIT_WINDOW_MS = 300_000

/**
 * `403` from the open route when the hand-off token is missing, malformed,
 * expired, bound to another workspace/user/session, or already used. One
 * error for every failure mode, so the response never says which check
 * failed — and, critically, the OpenChamber login is never attempted.
 * `code` is what a browser navigation is redirected with.
 */
export class WorkspaceHandoffTokenError extends HttpError {
  readonly code = 'workspace_handoff_invalid' as const

  constructor() {
    super(
      403,
      'a valid hand-off token is required to open this workspace; use the Open button in the Workspaces panel',
    )
    this.name = 'WorkspaceHandoffTokenError'
  }
}

/** `429` from the hand-off endpoints when the per-session budget is spent. */
export class WorkspaceHandoffRateLimitError extends HttpError {
  readonly code = 'workspace_rate_limited' as const
  readonly retryAfterSeconds: number

  constructor(retryAfterSeconds: number) {
    super(429, RATE_LIMITED_ERROR)
    this.name = 'WorkspaceHandoffRateLimitError'
    this.retryAfterSeconds = retryAfterSeconds
  }
}

/**
 * Query keys that would smuggle a credential into a stored URL. The registry
 * stores public/proxied URLs, so a URL that carries a secret is refused.
 */
const CREDENTIAL_QUERY_KEYS: ReadonlySet<string> = new Set([
  'access_token',
  'apikey',
  'api_key',
  'auth',
  'authorization',
  'client_secret',
  'credential',
  'credentials',
  'key',
  'password',
  'passwd',
  'pwd',
  'refresh_token',
  'secret',
  'token',
])

/** Columns selected into {@link WorkspaceRow}. */
const WORKSPACE_COLUMNS =
  'id, org_id, owner_user_id, name, kind, url, device_id, container_name, http_port, https_port, created_by, created_at'

/**
 * The registry columns plus the sealed credential, for the open route only.
 * `secret_ciphertext` never leaves this module (it is decrypted in memory and
 * is not part of {@link WorkspaceRow} or any API shape).
 */
const OPENABLE_WORKSPACE_COLUMNS = `${WORKSPACE_COLUMNS}, secret_ciphertext`

/** A registry row plus the sealed OpenChamber UI password. */
interface OpenableWorkspaceRow extends WorkspaceRow {
  secret_ciphertext: string | null
}

/** Options for {@link registerWorkspaceRoutes}. */
export interface WorkspaceRouteOptions {
  /**
   * Provisioner used only to derive `status` for Overseeker-provisioned rows
   * (`docker inspect`). Without it every row reports `unknown`, which is what
   * the isolated route tests want; the real app passes the shared instance.
   */
  provisioner?: OpenChamberProvisioner
  /**
   * Login client used by `GET /api/workspaces/:id/open` (default: a real
   * `fetch` POST to `127.0.0.1:<httpPort>/auth/session`). Tests inject a fake so
   * no OpenChamber instance is needed.
   */
  openChamberLogin?: OpenChamberLogin
  /**
   * Environment read for `INSTANCE_SECRET_KEY` (decrypting the stored UI
   * password) and `PUBLIC_URL` (the cookie's `Secure` flag). Default:
   * `process.env`; tests inject a fixed map.
   */
  env?: NodeJS.ProcessEnv
  /**
   * Loopback readiness attempt used by the open route before the login POST
   * (default: the provisioner's `GET /` probe). Tests inject a fake so no
   * container is needed.
   */
  readinessProbe?: OpenChamberReadinessProbe
  /** Readiness budget for the open route (default: 30 s). */
  readinessTimeoutMs?: number
  /** Delay between readiness attempts (default: 500 ms). */
  readinessPollIntervalMs?: number
  /** Delay between readiness attempts (default: `setTimeout`). */
  sleep?: OpenChamberSleep
  /** Hand-off token lifetime for the open route (default: 60 s). */
  handoffTokenTtlMs?: number
  /**
   * Per-session hand-off rate limit, applied independently to the
   * open-token mint and the open route (default: 10 per 5 minutes).
   */
  handoffRateLimit?: { max: number; windowMs: number }
}

export function registerWorkspaceRoutes(
  app: FastifyInstance,
  db: Db,
  options: WorkspaceRouteOptions = {},
): void {
  const env = options.env ?? process.env
  const loginToOpenChamber = options.openChamberLogin ?? createOpenChamberLogin()
  const readinessProbe = options.readinessProbe ?? defaultOpenChamberReadinessProbe
  const readinessTimeoutMs = options.readinessTimeoutMs ?? OPENCHAMBER_OPEN_READINESS_TIMEOUT_MS
  const readinessPollIntervalMs =
    options.readinessPollIntervalMs ?? OPENCHAMBER_OPEN_READINESS_POLL_INTERVAL_MS
  const readinessSleep =
    options.sleep ?? ((timeoutMs: number) => new Promise((resolve) => setTimeout(resolve, timeoutMs)))
  const handoffTokenTtlMs = options.handoffTokenTtlMs ?? HANDOFF_TOKEN_TTL_MS
  const handoffLimitConfig = options.handoffRateLimit ?? {
    max: HANDOFF_RATE_LIMIT_MAX,
    windowMs: HANDOFF_RATE_LIMIT_WINDOW_MS,
  }
  const mintHandoffLimiter = new FixedWindowRateLimiter(handoffLimitConfig)
  const openHandoffLimiter = new FixedWindowRateLimiter(handoffLimitConfig)

  /**
   * Load a workspace row with the caller's visibility rule (owners/admins
   * see every row in the org; members see org-shared rows plus their own).
   * A foreign id, an unknown id and another member's personal row are all
   * the same 404 — shared by the list, open-token and open routes.
   */
  async function loadOpenableWorkspace(
    session: SessionUser,
    workspaceId: string,
  ): Promise<OpenableWorkspaceRow> {
    const row = isOrgAdmin(session.role)
      ? await db.get<OpenableWorkspaceRow>(
          `SELECT ${OPENABLE_WORKSPACE_COLUMNS}
             FROM workspaces
            WHERE id = $1 AND org_id = $2`,
          [workspaceId, session.org.id],
        )
      : await db.get<OpenableWorkspaceRow>(
          `SELECT ${OPENABLE_WORKSPACE_COLUMNS}
             FROM workspaces
            WHERE id = $1 AND org_id = $2
              AND (owner_user_id IS NULL OR owner_user_id = $3)`,
          [workspaceId, session.org.id, session.user.id],
        )
    if (!row) throw new NotFoundError('workspace not found')
    return row
  }

  /**
   * Binding value that ties a hand-off token to this session: the SHA-256
   * of the session token (the same hash the `sessions` table is keyed by),
   * so the raw session token is never copied anywhere.
   */
  function sessionBindingHash(request: FastifyRequest): string {
    return hashSessionToken(readSessionToken(request) ?? '')
  }

  /** Throw the hand-off `429` when this session's budget for an endpoint is spent. */
  function checkHandoffRateLimit(limiter: FixedWindowRateLimiter, sessionHash: string): void {
    const decision = limiter.check(sessionHash)
    if (!decision.allowed) {
      throw new WorkspaceHandoffRateLimitError(decision.retryAfterSeconds)
    }
  }
  app.get('/api/workspaces', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      // Owners/admins administer the org's whole registry; members only see
      // org-shared rows plus the rows they own themselves.
      const rows = isOrgAdmin(session.role)
        ? await db.all<WorkspaceRow>(
            `SELECT ${WORKSPACE_COLUMNS}
               FROM workspaces
              WHERE org_id = $1
              ORDER BY created_at DESC, ctid DESC`,
            [session.org.id],
          )
        : await db.all<WorkspaceRow>(
            `SELECT ${WORKSPACE_COLUMNS}
               FROM workspaces
              WHERE org_id = $1
                AND (owner_user_id IS NULL OR owner_user_id = $2)
              ORDER BY created_at DESC, ctid DESC`,
            [session.org.id, session.user.id],
          )
      const statuses = await resolveWorkspaceStatuses(rows, options.provisioner)
      return reply.send({
        workspaces: rows.map((row, index) => rowToWorkspace(row, statuses[index] ?? 'unknown')),
      })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  /**
   * Mint the one-time hand-off token for the open route.
   *
   * A normal unsafe request, so the global CSRF token check and same-origin
   * guard apply: a cross-site page cannot make the victim's browser call
   * this, which is what closes the forced hand-off (see
   * src/handoff-tokens.ts and docs/tls-and-csrf.md). The reply carries the
   * token and the ready-to-navigate `openUrl`; the SPA navigates there
   * immediately. The token itself is never audited or logged.
   */
  app.post<{ Params: { id: string } }>(
    '/api/workspaces/:id/open-token',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const workspaceId = readWorkspaceId(request)
        const row = await loadOpenableWorkspace(session, workspaceId)
        const sessionHash = sessionBindingHash(request)
        checkHandoffRateLimit(mintHandoffLimiter, sessionHash)
        const { token, expiresAt } = mintHandoffToken(
          { workspaceId: row.id, userId: session.user.id, sessionHash },
          env,
          Date.now(),
          handoffTokenTtlMs,
        )
        return reply.send({
          token,
          openUrl: `/api/workspaces/${encodeURIComponent(row.id)}/open?${HANDOFF_TOKEN_QUERY_PARAM}=${encodeURIComponent(token)}`,
          expiresAt,
        })
      } catch (err) {
        if (err instanceof WorkspaceHandoffRateLimitError) {
          reply.header('retry-after', String(err.retryAfterSeconds))
        }
        return sendError(reply, err)
      }
    },
  )

  /**
   * One-click sign-in into an Overseeker-provisioned OpenChamber.
   *
   * The Workspaces panel mints a hand-off token (see the open-token route
   * above) and navigates here with it. The handler loads the row with
   * exactly the list route's visibility rule, verifies and consumes the
   * token — before the password is decrypted or OpenChamber is contacted,
   * so a tokenless or replayed request never performs a login — then
   * decrypts the sealed password, performs the loopback login POST,
   * re-issues the session as a browser cookie for the public URL's
   * host/port and redirects. Browser navigations that fail are sent back
   * to `/?open_error=<code>` (the `/?sso_error=` pattern) instead of a JSON
   * error page; API callers still get the 401/403/404/409/429/502 JSON
   * contract.
   */
  app.get<{ Params: { id: string } }>(
    '/api/workspaces/:id/open',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const workspaceId = readWorkspaceId(request)

        // Same visibility as GET /api/workspaces: owners/admins see every row in
        // the org; members see org-shared rows plus their own. A foreign id, an
        // unknown id and another member's personal row are all the same 404.
        const row = await loadOpenableWorkspace(session, workspaceId)

        // Hand-off gate: per-session rate limit, then verify + consume the
        // one-time token. Every failure is the same 403 and — critically —
        // happens before the password is decrypted or the login attempted,
        // so a cross-site navigation can no longer trigger a hand-off.
        const sessionHash = sessionBindingHash(request)
        checkHandoffRateLimit(openHandoffLimiter, sessionHash)
        const presented = handOffQueryParam(request)
        const verification =
          presented === undefined
            ? { ok: false as const, reason: 'malformed' as const }
            : verifyHandoffToken(
                presented,
                { workspaceId: row.id, userId: session.user.id, sessionHash },
                env,
              )
        if (!verification.ok) throw new WorkspaceHandoffTokenError()
        if (!(await consumeHandoffToken(db, verification.claims))) {
          throw new WorkspaceHandoffTokenError()
        }

        // External add-by-URL links keep their own sign-in page: Overseeker has
        // no credential for them and does not proxy them.
        if (row.kind !== 'openchamber' || !row.container_name) {
          throw new WorkspaceHandoffError(
            'workspace_not_managed',
            'this workspace is an external link; open it directly — one-click sign-in only works for Overseeker-provisioned OpenChamber instances',
          )
        }
        const httpPort = row.http_port
        if (!row.secret_ciphertext || typeof httpPort !== 'number') {
          throw new WorkspaceHandoffError(
            'workspace_sso_unavailable',
            'this managed OpenChamber instance has no stored sign-in credential; provision it again to enable one-click sign-in',
          )
        }

        // The password is decrypted for exactly one login POST. A missing or
        // rotated INSTANCE_SECRET_KEY, or a hand-edited ciphertext, is a 409 —
        // never a leak of the ciphertext and never a 500.
        const password = decryptWorkspaceSecret(row.secret_ciphertext, env)
        if (password === null) {
          throw new WorkspaceHandoffError(
            'workspace_sso_unavailable',
            'the stored OpenChamber sign-in credential cannot be decrypted (INSTANCE_SECRET_KEY changed?); provision the workspace again',
          )
        }

        // Wait for the instance to answer on loopback before the login:
        // after a recreate (`POST /api/admin/system/update`) or a restart
        // the container exists but its UI is not up yet, and a login POST
        // in that window used to fail with a 502. The recreate path itself
        // already waits (see the provisioner's `recreate()`), but the hand-off
        // must not assume it was the last thing to touch the container — a
        // restart, or an update that raced this Open, leaves the same gap.
        // A timeout is a 502 that names the wait, not a sign-in failure.
        if (
          !(await waitForOpenChamberReady(`http://127.0.0.1:${httpPort}/`, {
            timeoutMs: readinessTimeoutMs,
            pollIntervalMs: readinessPollIntervalMs,
            probe: readinessProbe,
            sleep: readinessSleep,
          }))
        ) {
          throw new WorkspaceNotReadyError()
        }

        // Login over loopback: never through the public URL, so the password
        // does not depend on Tailscale being reachable from the server itself.
        let login: OpenChamberLoginResult
        try {
          login = await loginToOpenChamber({
            url: `http://127.0.0.1:${httpPort}/auth/session`,
            password,
          })
        } catch {
          // Do not forward the underlying error: it may echo the request (and
          // therefore the password) in a network/diagnostics message.
          throw new HttpError(
            502,
            'could not reach the OpenChamber instance to sign in; the workspace may be stopped or still starting',
          )
        }
        if (!login.ok) {
          throw new HttpError(
            502,
            `OpenChamber refused the sign-in (HTTP ${login.status}); the stored password may be out of date`,
          )
        }

        const sessionToken = extractOpenChamberSessionValue(login.setCookies)
        if (!sessionToken) {
          throw new HttpError(
            502,
            'OpenChamber did not return a session cookie; the workspace may be stopped or still starting',
          )
        }

        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.workspaceOpen,
          targetType: 'workspace',
          targetId: row.id,
          metadata: {
            name: row.name,
            kind: row.kind,
            containerName: row.container_name,
            httpPort: row.http_port,
            httpsPort: row.https_port,
          },
          ip: clientIp(request),
        })

        // Cookies are host-scoped, not port-scoped: the browser will send this
        // to the same host on the workspace's HTTPS port, so the name must carry
        // that port (`oc_ui_session_<httpsPort>`, or no suffix when there is
        // none) rather than the loopback port OpenChamber saw during login.
        // `Secure` follows the session-cookie rule: `PUBLIC_URL` is https (or an
        // explicit `COOKIE_SECURE=1`).
        attachOpenChamberCookie(
          reply,
          openChamberSessionCookieName(row.https_port),
          sessionToken,
          isSessionCookieSecure(env),
        )
        return reply.code(302).header('location', row.url).send()
      } catch (err) {
        if (err instanceof WorkspaceHandoffRateLimitError) {
          reply.header('retry-after', String(err.retryAfterSeconds))
        }
        if (wantsHtmlResponse(request)) {
          return reply.redirect(`/?open_error=${encodeURIComponent(openErrorCode(err))}`)
        }
        return sendError(reply, err)
      }
    },
  )

  app.post('/api/workspaces', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      if (!isOrgAdmin(session.role)) {
        throw new ForbiddenError('workspaces can only be registered by owners and admins')
      }

      const body = asRecord(request.body)
      const name = parseWorkspaceName(body.name)
      const kind = parseWorkspaceKind(body.kind)
      const url = parseWorkspaceUrl(body.url)
      const scope = parseWorkspaceScope(body.scope)
      // A remote-desktop link may point at one of the org's devices so the
      // panel can open its live desktop pane; other kinds take no device.
      const deviceId = await parseWorkspaceDeviceId(
        db,
        session.org.id,
        session.user.id,
        kind,
        body.deviceId,
      )

      const workspace: Workspace = {
        id: newId(),
        orgId: session.org.id,
        ownerUserId: scope === 'user' ? session.user.id : null,
        name,
        kind,
        url,
        deviceId,
        createdBy: session.user.id,
        createdAt: nowIso(),
        // Add-by-URL links are not managed by Overseeker: no container, no ports.
        containerName: null,
        httpPort: null,
        httpsPort: null,
        provisioned: false,
        status: 'unknown',
      }

      await db.run(
        `INSERT INTO workspaces
           (id, org_id, owner_user_id, name, kind, url, device_id, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          workspace.id,
          workspace.orgId,
          workspace.ownerUserId,
          workspace.name,
          workspace.kind,
          workspace.url,
          workspace.deviceId,
          workspace.createdBy,
          workspace.createdAt,
        ],
      )

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.workspaceCreate,
        targetType: 'workspace',
        targetId: workspace.id,
        metadata: {
          name: workspace.name,
          kind: workspace.kind,
          scope,
          ...(workspace.deviceId ? { deviceId: workspace.deviceId } : {}),
        },
        ip: clientIp(request),
      })

      return reply.send(workspace)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.put<{ Params: { id: string } }>(
    '/api/workspaces/:id',
    async (request, reply) => {
      try {
        const { session, row } = await loadWorkspaceForWrite(db, request)
        const body = asRecord(request.body)
        const hasName = Object.prototype.hasOwnProperty.call(body, 'name')
        const hasUrl = Object.prototype.hasOwnProperty.call(body, 'url')
        if (!hasName && !hasUrl) throw new BadRequestError('name or url is required')

        const name = hasName ? parseWorkspaceName(body.name) : row.name
        const url = hasUrl ? parseWorkspaceUrl(body.url) : row.url

        await db.run(
          'UPDATE workspaces SET name = $1, url = $2 WHERE id = $3 AND org_id = $4',
          [name, url, row.id, session.org.id],
        )

        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.workspaceUpdate,
          targetType: 'workspace',
          targetId: row.id,
          metadata: {
            ...(hasName ? { name } : {}),
            ...(hasUrl ? { url } : {}),
          },
          ip: clientIp(request),
        })

        return reply.send({ ...rowToWorkspace(row), name, url })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.delete<{ Params: { id: string } }>(
    '/api/workspaces/:id',
    async (request, reply) => {
      try {
        const { session, row } = await loadWorkspaceForWrite(db, request)

        await db.run('DELETE FROM workspaces WHERE id = $1 AND org_id = $2', [
          row.id,
          session.org.id,
        ])

        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.workspaceDelete,
          targetType: 'workspace',
          targetId: row.id,
          metadata: { name: row.name, kind: row.kind },
          ip: clientIp(request),
        })

        return reply.send({ ok: true })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

/**
 * Map a raw row onto the API shape. `status` is supplied by the caller (the
 * list route inspects provisioned containers); it defaults to `unknown` for
 * mutation replies and external links.
 */
export function rowToWorkspace(
  row: WorkspaceRow,
  status: ContainerStatus = 'unknown',
): Workspace {
  return {
    id: row.id,
    orgId: row.org_id,
    ownerUserId: row.owner_user_id ?? null,
    name: row.name,
    kind: row.kind,
    url: row.url,
    deviceId: row.device_id ?? null,
    createdBy: row.created_by,
    createdAt: row.created_at,
    containerName: row.container_name ?? null,
    httpPort: row.http_port ?? null,
    httpsPort: row.https_port ?? null,
    provisioned: row.container_name !== null && row.container_name !== undefined,
    status,
  }
}

/**
 * `status` per row for a list response: `docker inspect` each provisioned
 * container (in parallel), `unknown` for external links and for inspection
 * failures (including when no provisioner is wired, as in isolated tests).
 */
async function resolveWorkspaceStatuses(
  rows: readonly WorkspaceRow[],
  provisioner: OpenChamberProvisioner | undefined,
): Promise<ContainerStatus[]> {
  return Promise.all(
    rows.map(async (row) => {
      if (!row.container_name || !provisioner) return 'unknown'
      try {
        return await provisioner.inspectStatus(row.container_name)
      } catch {
        // Status is informational only; a failed inspect must never fail the list.
        return 'unknown'
      }
    }),
  )
}

/**
 * Validate a workspace URL: an absolute `http(s)` URL with a hostname and no
 * embedded credentials. Returns the trimmed URL exactly as supplied (no
 * normalisation, so a stored link round-trips), or `null` when unusable.
 */
export function normaliseWorkspaceUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_WORKSPACE_URL_LENGTH) return null
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (!url.hostname) return null
  // `https://user:pass@host` would store a credential in the registry.
  if (url.username.length > 0 || url.password.length > 0) return null
  for (const key of url.searchParams.keys()) {
    if (CREDENTIAL_QUERY_KEYS.has(key.trim().toLowerCase())) return null
  }
  return trimmed
}

function isWorkspaceKind(value: unknown): value is WorkspaceKind {
  return typeof value === 'string' && WORKSPACE_KINDS.includes(value as WorkspaceKind)
}

function isOrgAdmin(role: Role): boolean {
  return role === 'owner' || role === 'admin'
}

function parseWorkspaceName(value: unknown): string {
  if (typeof value !== 'string') throw new BadRequestError('name is required')
  const name = value.trim()
  if (name.length === 0) throw new BadRequestError('name is required')
  if (name.length > MAX_WORKSPACE_NAME_LENGTH) {
    throw new BadRequestError(`name must be ${MAX_WORKSPACE_NAME_LENGTH} characters or fewer`)
  }
  return name
}

function parseWorkspaceKind(value: unknown): WorkspaceKind {
  if (!isWorkspaceKind(value)) {
    throw new BadRequestError(`kind must be one of: ${WORKSPACE_KINDS.join(', ')}`)
  }
  return value
}

/**
 * The device a `remote-desktop` link points at, or null.
 *
 * Only `remote-desktop` rows take a device: a device on any other kind is a
 * `400`. The device must belong to the caller's org — an unknown or foreign
 * id is a `404`, so the route never confirms another org's device exists.
 * `null`/omitted means "plain link, no device pane".
 */
async function parseWorkspaceDeviceId(
  db: Db,
  orgId: string,
  userId: string,
  kind: WorkspaceKind,
  value: unknown,
): Promise<string | null> {
  if (value === undefined || value === null) return null
  if (kind !== 'remote-desktop') {
    throw new BadRequestError('deviceId is only supported for remote-desktop links')
  }
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BadRequestError('deviceId must be a device id')
  }
  const deviceId = value.trim()
  // A remote-desktop link opens the caller's own device or one shared with full access.
  try {
    await loadDeviceForUse(db, orgId, userId, deviceId, 'full')
  } catch (err) {
    if (!(err instanceof ConflictError)) throw err
  }
  return deviceId
}

/** `scope` defaults to org-shared; anything other than `org`/`user` is a 400. */
function parseWorkspaceScope(value: unknown): WorkspaceScope {
  if (value === undefined || value === null) return 'org'
  if (value === 'org' || value === 'user') return value
  throw new BadRequestError("scope must be 'org' or 'user'")
}

function parseWorkspaceUrl(value: unknown): string {
  const url = normaliseWorkspaceUrl(value)
  if (!url) throw new BadRequestError('url must be a public http(s) URL without credentials')
  return url
}

/**
 * Session + org-scoped lookup for PUT/DELETE, enforcing the write permission:
 * an owner/admin of the org, or the user who owns the workspace.
 * Throws 401 (no session), 404 (unknown/foreign id) or 403 (no permission).
 */
async function loadWorkspaceForWrite(
  db: Db,
  request: FastifyRequest,
): Promise<{ session: SessionUser; row: WorkspaceRow }> {
  const session = await requireSession(db, request)
  const id = readWorkspaceId(request)
  const row = await db.get<WorkspaceRow>(
    `SELECT ${WORKSPACE_COLUMNS} FROM workspaces WHERE id = $1 AND org_id = $2`,
    [id, session.org.id],
  )
  if (!row) throw new NotFoundError('workspace not found')
  if (!canWriteWorkspace(session.role, row, session.user.id)) {
    throw new ForbiddenError('only owners, admins or the workspace owner can change this workspace')
  }
  return { session, row }
}

function canWriteWorkspace(role: Role, row: WorkspaceRow, userId: string): boolean {
  return isOrgAdmin(role) || (row.owner_user_id !== null && row.owner_user_id === userId)
}

function readWorkspaceId(request: FastifyRequest): string {
  const raw = (request.params as { id?: unknown } | undefined)?.id
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new BadRequestError('workspace id is required')
  }
  return raw
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * Poll a loopback URL until it answers below 500 (any HTTP response from the
 * UI counts as ready, including a 401 from an auth wall) or the budget runs
 * out. Mirrors the provisioner's `waitForReadiness` (which `recreate()` uses
 * after `docker run`); this one is exported so the open route — and its
 * tests — can wait on the same terms without a provisioner.
 */
export async function waitForOpenChamberReady(
  url: string,
  options: {
    timeoutMs: number
    pollIntervalMs: number
    probe: OpenChamberReadinessProbe
    sleep: OpenChamberSleep
  },
): Promise<boolean> {
  let remaining = options.timeoutMs
  for (;;) {
    let status: number | null = null
    try {
      status = await options.probe(url, Math.max(1, remaining))
    } catch {
      // A probe exception is just a not-yet-ready attempt; never expose it.
    }
    if (status !== null && status >= 100 && status < 500) return true
    if (remaining <= 0) return false
    const pause = Math.min(options.pollIntervalMs, remaining)
    try {
      await options.sleep(pause)
    } catch {
      // A failed delay must not bypass the timeout; consume the budget.
    }
    remaining -= pause
    if (remaining <= 0) return false
  }
}

/* ------------------------------------------------------------------------- */
/* OpenChamber hand-off helpers                                              */
/* ------------------------------------------------------------------------- */

/**
 * Name of the browser cookie for a workspace's public URL.
 *
 * OpenChamber names its cookie after the request Host, so the instance on
 * `127.0.0.1:<httpPort>` returns `oc_ui_session_<httpPort>`. The browser will
 * navigate to the Tailscale URL (`https://<dns>:<httpsPort>/`), and cookies are
 * host-scoped but **not** port-scoped, so the value must be re-issued as
 * `oc_ui_session_<httpsPort>` for the browser to send it to that host/port. A
 * workspace without an HTTPS port (so the URL has no explicit port) gets the
 * unsuffixed `oc_ui_session`.
 */
export function openChamberSessionCookieName(
  httpsPort: number | null | undefined,
): string {
  return typeof httpsPort === 'number' && Number.isInteger(httpsPort) && httpsPort > 0
    ? `${OPENCHAMBER_SESSION_COOKIE_PREFIX}_${httpsPort}`
    : OPENCHAMBER_SESSION_COOKIE_PREFIX
}

/**
 * Extract the session value from the `Set-Cookie` headers OpenChamber returned.
 *
 * Accepts both names OpenChamber uses (`oc_ui_session` and
 * `oc_ui_session_<port>`), ignores every other cookie, strips an RFC 6265
 * quoted value and returns `null` when no usable value is present.
 */
export function extractOpenChamberSessionValue(setCookies: readonly string[]): string | null {
  for (const header of setCookies) {
    if (typeof header !== 'string' || header.length === 0) continue
    const pair = header.split(';', 1)[0] ?? ''
    const equals = pair.indexOf('=')
    if (equals <= 0) continue
    const name = pair.slice(0, equals).trim()
    if (
      name !== OPENCHAMBER_SESSION_COOKIE_PREFIX &&
      !name.startsWith(`${OPENCHAMBER_SESSION_COOKIE_PREFIX}_`)
    ) {
      continue
    }
    let value = pair.slice(equals + 1).trim()
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1)
    }
    if (value.length > 0) return value
  }
  return null
}

/**
 * `Set-Cookie` value for the hand-off cookie, used when the cookie plugin is
 * not registered (the real app always has it; this keeps isolated route tests
 * and embedders working).
 */
export function serializeOpenChamberCookie(name: string, value: string, secure: boolean): string {
  const parts = [
    `${name}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${OPENCHAMBER_SESSION_MAX_AGE_SECONDS}`,
  ]
  if (secure) parts.push('Secure')
  return parts.join('; ')
}

/**
 * Set the HttpOnly browser cookie that will be sent to OpenChamber. The value
 * comes from OpenChamber's own `Set-Cookie`, so it is forwarded verbatim rather
 * than percent-encoded (the instance parses its own raw format).
 */
function attachOpenChamberCookie(
  reply: FastifyReply,
  name: string,
  value: string,
  secure: boolean,
): void {
  const cookieReply = reply as FastifyReply & {
    setCookie?: (name: string, value: string, options: Record<string, unknown>) => unknown
  }
  if (typeof cookieReply.setCookie === 'function') {
    cookieReply.setCookie(name, value, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      maxAge: OPENCHAMBER_SESSION_MAX_AGE_SECONDS,
      secure,
      encode: (raw: string) => raw,
    })
    return
  }
  reply.header('set-cookie', serializeOpenChamberCookie(name, value, secure))
}

/** True for a browser navigation (the Workspaces panel link) vs an API caller. */
function wantsHtmlResponse(request: FastifyRequest): boolean {
  const accept = request.headers.accept
  return typeof accept === 'string' && accept.toLowerCase().includes('text/html')
}

/** The `hand-off` query parameter of an open request, if present. */
function handOffQueryParam(request: FastifyRequest): string | undefined {
  const query = request.query as Record<string, unknown> | undefined
  const value = query?.[HANDOFF_TOKEN_QUERY_PARAM]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Failure code a browser is redirected with (`/?open_error=<code>`), mirroring
 * the OIDC `/?sso_error=` contract. API callers get the HTTP status instead.
 */
function openErrorCode(err: unknown): string {
  if (err instanceof WorkspaceNotReadyError) return err.code
  if (err instanceof WorkspaceHandoffError) return err.code
  if (err instanceof WorkspaceHandoffTokenError) return err.code
  if (err instanceof WorkspaceHandoffRateLimitError) return err.code
  if (err instanceof HttpError) {
    if (err.statusCode === 401) return 'workspace_unauthorized'
    if (err.statusCode === 404) return 'workspace_not_found'
    if (err.statusCode === 502 || err.statusCode === 503) return 'workspace_login_failed'
  }
  return 'workspace_open_failed'
}

/** Every `Set-Cookie` value in a fetch response (Node 20+ exposes a getter). */
function readSetCookieHeaders(headers: Headers): string[] {
  const withGetter = headers as Headers & { getSetCookie?: () => string[] }
  if (typeof withGetter.getSetCookie === 'function') return withGetter.getSetCookie()
  const combined = headers.get('set-cookie')
  return combined ? splitSetCookieHeader(combined) : []
}

/** Split a combined `Set-Cookie` header; commas inside attributes are kept. */
function splitSetCookieHeader(value: string): string[] {
  const parts: string[] = []
  let start = 0
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] !== ',') continue
    if (/^\s*[!#$%&'*+\-.^_`|~0-9A-Za-z]+=/.test(value.slice(index + 1))) {
      parts.push(value.slice(start, index).trim())
      start = index + 1
    }
  }
  parts.push(value.slice(start).trim())
  return parts.filter((part) => part.length > 0)
}
