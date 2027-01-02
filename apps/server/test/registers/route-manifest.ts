/**
 * The route manifest: every route the app registers, who may call it, and
 * whose thing it touches.
 *
 * Nothing here enforces anything by itself. The test beside it builds the
 * real app, diffs Fastify's registrations against this list in both
 * directions, and then checks the declarations against the handlers — a
 * route claiming a session must reach requireSession, a public route must
 * not, an admin route must contain a role check, and the two WebSockets
 * can't be declared as plain HTTP. What that buys is modest and real:
 * adding a route forces a one-line statement of who may call it, in a file
 * a reviewer sees, and forgetting to think about it stops being possible.
 * Whether the handler's object check is actually right remains the job of
 * the adversarial isolation tests and the SQL owner-predicate guard.
 *
 * `object` is the sentence that matters most. "Session" alone says almost
 * nothing, because nearly every isolation bug is a signed-in member
 * reaching another member's device, conversation or credential. The
 * sentence names whose thing this is and what makes it theirs, including
 * the awkward cases: an admin may disconnect a device they can't use,
 * cancel a queued prompt in a conversation they can't read, and deliver a
 * credential only to a device they personally own.
 *
 * Out of scope, stated plainly: the built web bundle and its SPA fallback.
 * Static serving registers only when a web dist exists, the test deletes
 * WEB_DIST and the app refuses the default dist under Vitest, so those
 * routes never appear here. They're public files with no account data, and
 * a manifest that changed shape depending on whether someone had run a
 * web build would be worse than one that names the gap.
 */
import type { RouteDeclaration, RouteModifier, RoutePrincipal } from './routes.js'

const route = (
  method: string,
  url: string,
  principal: RoutePrincipal,
  object: string,
  modifiers: readonly RouteModifier[] = [],
  socket = false,
): RouteDeclaration => ({ method, url, principal, object, modifiers, socket })

const publicRoute = (m: string, u: string, o: string, mods: readonly RouteModifier[] = ['legal-exempt']) =>
  route(m, u, 'public', o, mods)
const credentials = (m: string, u: string, o: string) => route(m, u, 'credentials', o, ['legal-exempt'])
const oidc = (m: string, u: string, o: string) => route(m, u, 'oidc', o, ['legal-exempt'])
const recovery = (m: string, u: string, o: string) => route(m, u, 'recovery-token', o, ['legal-exempt'])
const scim = (m: string, u: string, o: string) => route(m, u, 'scim-bearer', o, ['legal-exempt'])
const session = (m: string, u: string, o: string, mods: readonly RouteModifier[] = []) => route(m, u, 'session', o, mods)
const socket = (m: string, u: string, o: string) => route(m, u, 'session', o, [], true)

export const ROUTE_MANIFEST: readonly RouteDeclaration[] = [
  // app.ts
  publicRoute('GET', '/health', 'Liveness only; the probe names no org, user or device.'),
  publicRoute('GET', '/api/health', 'Liveness only; the probe names no org, user or device.'),

  // routes/ops-health.ts
  publicRoute('GET', '/api/ready', 'Readiness probe checking DB connectivity via bounded SELECT 1; names no org, user, device, or error details.'),
  route('GET', '/api/metrics', 'session-or-metrics-token', 'Secret-free operational server metrics (uptime, active run count, node tunnel counters, DB probe latency, memory RSS); requires the server administrator session or constant-time MOREHELM_METRICS_TOKEN.', ['instance-admin']),
  publicRoute('GET', '/install.sh', 'A closed list of install assets, served file by file with no directory to traverse.'),
  publicRoute('GET', '/install.ps1', 'A closed list of install assets, served file by file with no directory to traverse.'),
  publicRoute('GET', '/install/launchd.plist.template', 'A closed list of install assets, served file by file with no directory to traverse.'),
  publicRoute('GET', '/install/systemd.service.template', 'A closed list of install assets, served file by file with no directory to traverse.'),
  publicRoute('GET', '/install/node-tunnel.mjs', 'A closed list of install assets, served file by file with no directory to traverse.'),
  publicRoute('GET', '/install/morehelm-node.sh', 'A closed list of install assets, served file by file with no directory to traverse.'),
  publicRoute('GET', '/install/*', 'A closed list of install assets, served file by file with no directory to traverse.'),

  // routes/updates.ts
  publicRoute('GET', '/updates/latest.json', 'The desktop update feed from its configured directory; no account data rides along.'),
  publicRoute('GET', '/updates/:file', 'The desktop update feed from its configured directory; no account data rides along.'),

  // routes/auth.ts
  publicRoute('GET', '/api/auth/status', 'Whether sign-in is open and which methods exist, before anyone has an account to protect.'),
  publicRoute('GET', '/api/auth/csrf', 'A CSRF token for the caller\'s own browser.'),
  credentials('POST', '/api/auth/register', 'A new account, gated by registration policy and the setup token where one is required.'),
  credentials('POST', '/api/auth/login', 'The account whose password (and TOTP, when enrolled) the caller proves.'),
  credentials('POST', '/api/auth/invites/accept', 'The invite whose token the caller presents, matched by hash and re-checked against its creator.'),
  credentials('POST', '/api/auth/logout', 'The session whose cookie the caller holds; no cookie means nothing to end.'),
  session('GET', '/api/auth/me', 'The caller\'s own account, org and role.', ['legal-exempt']),

  // routes/recovery.ts
  recovery('POST', '/api/auth/recovery/inspect', 'The account under the single-use recovery token the caller presents; the token is a hold, never a session.'),
  recovery('POST', '/api/auth/recovery/totp-setup', 'The account under the single-use recovery token the caller presents; the token is a hold, never a session.'),
  recovery('POST', '/api/auth/recovery/complete', 'The account under the single-use recovery token the caller presents; the token is a hold, never a session.'),

  // routes/auth.ts
  oidc('GET', '/api/auth/oidc/status', 'Which SSO issuers exist, so the sign-in page can offer them.'),
  oidc('GET', '/api/auth/oidc/start', 'A fresh sign-in state for the caller\'s browser.'),
  session('GET', '/api/account/sso-link', 'The caller\'s own linked identity status.'),
  session('POST', '/api/auth/oidc/link/start', 'The caller\'s own account, linking a new identity after fresh re-authentication.', ['fresh-reauth']),
  oidc('GET', '/api/auth/oidc/callback', 'The identity the issuer just proved, matched to an account or refused.'),
  session('POST', '/api/auth/desktop/code', 'A one-time code for the caller\'s own account, tied to the caller\'s session.'),
  credentials('POST', '/api/auth/desktop/exchange', 'The one-time code plus the verifier only the desktop app holds; CSRF-protected.'),
  oidc('POST', '/api/auth/oidc/totp', 'The half-finished sign-in whose challenge token the caller holds.'),

  // routes/account.ts
  session('POST', '/api/account/password', 'The caller\'s own password, after proving the current one.'),
  session('GET', '/api/account/sessions', 'The caller\'s own sessions; another user\'s session id matches nothing.'),
  session('DELETE', '/api/account/sessions/:id', 'The caller\'s own sessions; another user\'s session id matches nothing.'),
  session('POST', '/api/account/sessions/revoke-others', 'The caller\'s own sessions; another user\'s session id matches nothing.'),
  session('PUT', '/api/account/appearance', 'The caller\'s own synced surface mode and accent color.'),

  // routes/audit.ts
  session('GET', '/api/audit', 'The caller\'s org audit log, which members cannot read.', ['org-admin']),
  session('GET', '/api/audit/export.csv', 'The caller\'s org audit log, which members cannot read.', ['org-admin']),

  // routes/devices.ts
  session('GET', '/api/devices', 'The caller\'s own devices in full, plus summary rows for the rest of the org when the caller is an admin; creation follows the registration policy.'),
  session('GET', '/api/devices/hub-terminal', 'Instance-admin status for the hub\'s own installer-configured Open Terminal device (non-admins receive configured: false; never returns the token).'),
  session('POST', '/api/devices/hub-terminal/connect', 'Instance-admin 1-click registration of the hub\'s own installer-configured Open Terminal device.', ['instance-admin']),
  session('GET', '/api/devices/sharing', 'The caller\'s own devices with their active sharing grants and pending requests; no admin role needed.'),
  session('GET', '/api/devices/:id/grants', 'Device owner only; active and historical grants plus pending requests for that device.'),
  session('POST', '/api/devices/:id/grants', 'Device owner only; creating a full-use grant requires fresh re-authentication.', ['fresh-reauth']),
  session('PATCH', '/api/devices/:id/grants/:grantId', 'Device owner only; upgrading read to full requires fresh re-authentication and downgrading tears down live full-use work.', ['fresh-reauth']),
  session('DELETE', '/api/devices/:id/grants/:grantId', 'Device owner only; revokes an active grant and tears down live work.'),
  session('PATCH', '/api/devices/:id/requestable', 'Device owner only; toggles whether non-admin org members may request access to this device.'),
  session('POST', '/api/devices/:id/grant-requests', 'Org member if device is requestable, or org owner/admin for any device in the org.'),
  session('POST', '/api/devices/:id/grant-requests/:requestId/resolve', 'Device owner only; approving a full-use request requires fresh re-authentication.', ['fresh-reauth']),
  session('GET', '/api/devices/:id/activity', 'Device owner only; per-device audit activity feed (no admin role needed).'),
  session('GET', '/api/devices/:id/sharing-disclosure', 'Device owner only; secret-free names/counts of delivered MCP servers and providers.'),
  session('POST', '/api/devices', 'The caller\'s own devices in full, plus summary rows for the rest of the org when the caller is an admin; creation follows the registration policy.'),
  session('POST', '/api/devices/pairing-codes', 'The caller\'s own pairing codes, created under the org registration policy.'),
  session('GET', '/api/devices/pairing-codes/:id', 'The caller\'s own pairing codes, created under the org registration policy.'),
  session('GET', '/api/devices/enrollment-keys', 'The caller\'s own keys, or every key in the org for owners and admins; never the key or its hash.'),
  session('POST', '/api/devices/enrollment-keys', 'Creates a key owned by the caller under the org registration policy, after fresh re-authentication.', ['fresh-reauth']),
  session('DELETE', '/api/devices/enrollment-keys/:id', 'The key\'s creator, or an org owner/admin.'),
  route('POST', '/api/pair/claim', 'pairing-code', 'The pairing code the device presents, matched by hash; the device belongs to the code\'s creator.', ['legal-exempt']),
  session('PATCH', '/api/devices/:id', 'The caller\'s own device; an admin who doesn\'t own it may not edit or delete it.'),
  session('DELETE', '/api/devices/:id', 'The caller\'s own device; an admin who doesn\'t own it may not edit or delete it.'),
  session('POST', '/api/devices/:id/disconnect', 'The caller\'s own device, or any org device for an admin — disconnect is the whole of admin device power.'),
  session('POST', '/api/devices/:id/reconnect', 'The caller\'s own device only; nobody reconnects a machine for its owner.'),
  session('GET', '/api/devices/:id/files', 'Files and git on the caller\'s own device through the device-use gate.'),
  session('GET', '/api/devices/:id/dirs', 'Files and git on the caller\'s own device through the device-use gate.'),
  session('GET', '/api/devices/:id/git', 'Files and git on the caller\'s own device through the device-use gate.'),
  session('GET', '/api/devices/:id/git/diff', 'Files and git on the caller\'s own device through the device-use gate.'),
  session('POST', '/api/devices/:id/git/commit', 'Files and git on the caller\'s own device through the device-use gate.'),
  session('POST', '/api/devices/:id/git/pr', 'Files and git on the caller\'s own device through the device-use gate.'),
  session('GET', '/api/devices/:id/files/content', 'Files and git on the caller\'s own device through the device-use gate.'),
  session('GET', '/api/devices/:id/files/download', 'Raw binary file download on the caller\'s own device through the device-use gate.'),
  session('GET', '/api/hub-workspaces/me', 'Caller\'s own opt-in Hub Workspace status.'),
  session('POST', '/api/hub-workspaces/me/start', 'Start caller\'s own opt-in Hub Workspace container.'),
  session('POST', '/api/hub-workspaces/me/stop', 'Stop caller\'s own running Hub Workspace container.'),
  session('DELETE', '/api/hub-workspaces/me', 'Delete caller\'s own Hub Workspace container and data.'),

  // routes/device-file-ops.ts
  session('POST', '/api/devices/:id/files/upload', 'Bounded file upload on the caller\'s own open-terminal device through the writable device-use gate.'),
  session('POST', '/api/devices/:id/files/mkdir', 'Folder creation on the caller\'s own open-terminal device through the writable device-use gate.'),
  session('POST', '/api/devices/:id/files/rename', 'File or folder rename on the caller\'s own open-terminal device through the writable device-use gate.'),
  session('DELETE', '/api/devices/:id/files', 'File or folder deletion on the caller\'s own open-terminal device through the writable device-use gate.'),

  // routes/code-tools.ts
  session('PUT', '/api/devices/:id/files/content', 'Files and git on the caller\'s own device through the device-use gate.'),
  session('GET', '/api/devices/:id/git/refs', 'Files and git on the caller\'s own device through the device-use gate.'),
  session('GET', '/api/devices/:id/git/compare', 'Files and git on the caller\'s own device through the device-use gate.'),
  session('POST', '/api/devices/:id/git/branch', 'Files and git on the caller\'s own device through the device-use gate.'),

  // routes/git.ts
  session('POST', '/api/devices/:id/git/pull', 'Git pull on the caller\'s own device through the full device-use gate, blocked when another live chat uses the same checkout.'),
  session('GET', '/api/devices/:id/git/pr-status', 'Current branch Pull/Merge Request link and CI checks summary on the caller\'s own device through the read device-use gate.'),
  session('POST', '/api/devices/:id/git/stacked-pr', 'Commit, push, and open a Pull/Merge Request in one locked action on the caller\'s own device through the full device-use gate.'),
  session('GET', '/api/conversations/:id/worktree/setup', 'Worktree setup command status for a conversation the caller may see.'),
  session('PUT', '/api/conversations/:id/worktree/setup', 'Update worktree setup command status for the caller\'s own conversation (creator-only).'),

  // routes/preview.ts
  session('GET', '/api/devices/:id/preview/ports', 'Listening localhost dev-server ports on the caller\'s own device through the read device-use gate.'),
  session('POST', '/api/devices/:id/preview/ports/stop', 'Safely stop a verified listening dev server on the caller\'s own device through the full device-use gate.'),

  // routes/commit-message.ts
  session('POST', '/api/conversations/:id/commit-message', 'The caller\'s own conversation and device; the diff goes to that chat\'s model.'),

  // routes/workspaces.ts
  session('GET', '/api/workspaces', 'Workspaces the caller may see — their own plus org-shared rows, with admins seeing the org; registering one needs an admin.'),
  session('POST', '/api/workspaces/:id/open-token', 'A workspace the caller may open, with the one-click handoff bound to that caller.'),
  session('GET', '/api/workspaces/:id/open', 'A workspace the caller may open, with the one-click handoff bound to that caller.'),
  session('POST', '/api/workspaces', 'Workspaces the caller may see — their own plus org-shared rows, with admins seeing the org; registering one needs an admin.', ['org-admin']),
  session('PUT', '/api/workspaces/:id', 'A workspace the caller owns, or any in the org for an admin.'),
  session('DELETE', '/api/workspaces/:id', 'A workspace the caller owns, or any in the org for an admin.'),

  // routes/provision.ts
  session('POST', '/api/workspaces/provision', 'A new provisioned workspace in the caller\'s org, which only admins may create.', ['org-admin']),
  session('POST', '/api/workspaces/provision-shared', 'A new provisioned workspace in the caller\'s org, which only admins may create.', ['org-admin']),
  session('POST', '/api/workspaces/provision-open-terminal', 'A new provisioned workspace in the caller\'s org, which only admins may create.', ['org-admin']),
  session('POST', '/api/workspaces/:id/start', 'A provisioned workspace the caller owns, or any in the org for an admin.'),
  session('POST', '/api/workspaces/:id/stop', 'A provisioned workspace the caller owns, or any in the org for an admin.'),
  session('POST', '/api/workspaces/:id/restart', 'A provisioned workspace the caller owns, or any in the org for an admin.'),
  session('POST', '/api/workspaces/:id/deprovision', 'A provisioned workspace in the caller\'s org, removed by an admin.', ['org-admin']),

  // routes/settings.ts
  session('GET', '/api/admin/settings', 'Instance settings; repointing the email provider additionally needs fresh re-authentication.', ['instance-admin']),
  session('PUT', '/api/admin/settings', 'Instance settings; repointing the email provider additionally needs fresh re-authentication.', ['instance-admin', 'fresh-reauth']),
  session('POST', '/api/admin/settings/email/test', 'Instance email configuration, tested without exposing its secrets.', ['instance-admin']),

  // routes/remote-access.ts
  session('GET', '/api/admin/remote-access', 'Instance-wide zero-client remote access tunnel status and binary availability (never returns tunnel tokens).', ['instance-admin']),
  session('PUT', '/api/admin/remote-access', 'Instance-wide zero-client remote access configuration behind fresh re-authentication and MFA/SSO safety gate.', ['instance-admin', 'fresh-reauth']),
  session('POST', '/api/admin/remote-access/start', 'Start the configured zero-client remote access tunnel behind fresh re-authentication.', ['instance-admin', 'fresh-reauth']),
  session('POST', '/api/admin/remote-access/stop', 'Stop the active zero-client remote access tunnel behind fresh re-authentication.', ['instance-admin', 'fresh-reauth']),

  // routes/instance-admins.ts
  session('GET', '/api/admin/admins', 'The instance-admin seats themselves, guarded against removing the last one.', ['instance-admin']),
  session('POST', '/api/admin/admins', 'The instance-admin seats themselves, behind fresh re-authentication and guarded against removing the last one.', ['instance-admin', 'fresh-reauth']),
  session('DELETE', '/api/admin/admins/:userId', 'The instance-admin seats themselves, behind fresh re-authentication and guarded against removing the last one.', ['instance-admin', 'fresh-reauth']),
  session('POST', '/api/admin/admins/transfer', 'The instance-admin seats themselves, behind fresh re-authentication and guarded against removing the last one.', ['instance-admin', 'fresh-reauth']),

  // routes/backup.ts
  session('POST', '/api/admin/backup', 'A whole-instance backup or restore, behind fresh re-authentication because it carries everyone\'s data.', ['instance-admin', 'fresh-reauth']),
  session('POST', '/api/admin/backup/restore', 'A whole-instance backup or restore, behind fresh re-authentication because it carries everyone\'s data.', ['instance-admin', 'fresh-reauth']),

  // routes/org-oidc.ts
  session('GET', '/api/org/oidc', 'The caller\'s org SSO configuration, for org admins.', ['org-admin']),
  session('PUT', '/api/org/oidc', 'The caller\'s org SSO configuration, for org admins behind fresh re-authentication.', ['org-admin', 'fresh-reauth']),

  // routes/org-device-registration.ts
  session('GET', '/api/org/device-registration', 'Which roles in the caller\'s org may register devices, set by org admins.', ['org-admin']),
  session('PUT', '/api/org/device-registration', 'Which roles in the caller\'s org may register devices, set by org admins.', ['org-admin']),

  // routes/default-models.ts
  session('GET', '/api/default-model', 'The default models for new chats: the org\'s and the caller\'s own.'),
  session('PUT', '/api/default-model', 'The caller\'s own default model, on their own membership row.'),
  session('PUT', '/api/org/default-model', 'The org\'s default model, set by org admins.', ['org-admin']),

  // routes/system.ts
  session('GET', '/api/admin/system', 'The hub host itself: image, updates and restart, for instance admins only.', ['instance-admin']),
  session('POST', '/api/admin/system/pull', 'The hub host itself: image, updates and restart, for instance admins only.', ['instance-admin']),
  session('GET', '/api/admin/system/upgrade-check', 'The hub host itself: image, updates and restart, for instance admins only.', ['instance-admin']),
  session('POST', '/api/admin/system/upgrade-check', 'The hub host itself: image, updates and restart, for instance admins only.', ['instance-admin']),
  session('POST', '/api/admin/system/restart', 'The hub host itself: image, updates and restart, for instance admins only.', ['instance-admin']),
  session('POST', '/api/admin/system/update', 'The hub host itself: image, updates and restart, for instance admins behind fresh re-authentication.', ['instance-admin', 'fresh-reauth']),

  // routes/conversations.ts
  session('GET', '/api/conversations', 'The caller\'s own conversations plus the ones shared with them, never the whole org\'s; a new one runs on their own device.'),
  session('POST', '/api/conversations', 'The caller\'s own conversations plus the ones shared with them, never the whole org\'s; a new one runs on their own device.'),
  session('POST', '/api/conversations/:id/messages/:messageId/truncate', 'Messages in the caller\'s own conversation.'),
  session('POST', '/api/conversations/:id/branches/select', 'Active branch leaf in the caller\'s own conversation.'),
  session('GET', '/api/conversations/:id/export', 'A conversation the caller created or was shared; continuing a shared one forks it onto their own device.'),
  session('GET', '/api/conversations/:id', 'A conversation the caller may see for reading, their own for editing, while deletion is the creator\'s or an org admin\'s.'),
  session('PATCH', '/api/conversations/:id', 'A conversation the caller may see for reading, their own for editing, while deletion is the creator\'s or an org admin\'s.'),
  session('PATCH', '/api/conversations/:id/pin', 'The caller\'s own conversation.'),
  session('POST', '/api/conversations/:id/archive', 'The caller\'s own conversation.'),
  session('POST', '/api/conversations/:id/restore', 'The caller\'s own conversation.'),
  session('POST', '/api/conversations/:id/share', 'Shares of the caller\'s own conversation, granted view-only to named org members.'),
  session('DELETE', '/api/conversations/:id/share/:userId', 'Shares of the caller\'s own conversation, granted view-only to named org members.'),
  session('POST', '/api/conversations/:id/commands/:commandId', 'Creator-owned chat only; the command comes from its project, which the caller must reach, and the computer needs full access. Returns text, runs nothing.'),
  session('POST', '/api/conversations/:id/worktree', 'The caller\'s own conversation, on a computer they have full access to.'),
  session('DELETE', '/api/conversations/:id/worktree', 'The caller\'s own conversation, on a computer they have full access to.'),
  session('POST', '/api/conversations/:id/fork', 'A conversation the caller created or was shared; continuing a shared one forks it onto their own device.'),
  session('DELETE', '/api/conversations/:id', 'A conversation the caller may see for reading, their own for editing, while deletion is the creator\'s or an org admin\'s.'),
  session('GET', '/api/conversations/:id/messages', 'A conversation the caller created or was shared; continuing a shared one forks it onto their own device.'),

  // routes/projects.ts
  session('GET', '/api/projects', 'Projects the caller owns or that are shared with them; workspace admins also see projects without an owner.'),
  session('POST', '/api/projects', 'Create a project, private to the caller until they share it.'),
  session('GET', '/api/projects/:id', 'A project the caller can use; no access is a 404.'),
  session('PATCH', '/api/projects/:id', 'A project the caller can edit.'),
  session('DELETE', '/api/projects/:id', 'The caller\'s own project (workspace owners/admins for one without an owner); chats in it are kept.'),
  session('GET', '/api/projects/:id/sharing', 'Who a project is shared with, plus the workspace group names to pick from; only for whoever manages the project.'),
  session('PUT', '/api/projects/:id/sharing', 'Replace who a project is shared with; only for whoever manages it, limited to members and groups of the workspace, audited.'),
  session('GET', '/api/projects/:id/conversations', 'Conversations the caller may personally see, in a project they can use.'),
  session('POST', '/api/projects/:id/attachments', 'Upload a file to a project the caller can edit.'),
  session('GET', '/api/projects/:id/attachments', 'Files of a project the caller can use.'),
  session('POST', '/api/projects/:id/search', 'Search the indexed files of a project the caller can use.'),
  session('GET', '/api/projects/:id/attachments/:attachmentId', 'One file of a project the caller can use.'),
  session('DELETE', '/api/projects/:id/attachments/:attachmentId', 'Delete a file from a project the caller can edit.'),

  // routes/prompts.ts
  session('GET', '/api/prompts', 'The caller\'s own private prompts.'),
  session('POST', '/api/prompts', 'The caller\'s own private prompts.'),
  session('PATCH', '/api/prompts/:id', 'The caller\'s own private prompts.'),
  session('DELETE', '/api/prompts/:id', 'The caller\'s own private prompts.'),
  session('GET', '/api/projects/:id/prompts', 'Prompts of a project the caller can use.'),
  session('POST', '/api/projects/:id/prompts', 'Prompts of a project the caller can edit.'),
  session('PATCH', '/api/projects/:id/prompts/:promptId', 'Prompts of a project the caller can edit.'),
  session('DELETE', '/api/projects/:id/prompts/:promptId', 'Prompts of a project the caller can edit.'),
  session('GET', '/api/conversations/:id/available-prompts', 'Prompts available in a conversation the caller may see: their private ones plus those of a project they can use.'),

  // routes/memories.ts
  session('GET', '/api/memories', 'The caller\'s own memories and memory settings in their org.'),
  session('POST', '/api/memories', 'The caller\'s own memories and memory settings in their org.'),
  session('PATCH', '/api/memories/:id', 'The caller\'s own memories and memory settings in their org.'),
  session('DELETE', '/api/memories/:id', 'The caller\'s own memories and memory settings in their org.'),
  session('DELETE', '/api/memories', 'The caller\'s own memories and memory settings in their org.'),
  session('PUT', '/api/memories/settings', 'The caller\'s own memories and memory settings in their org.'),

  // routes/user-instructions.ts
  session('GET', '/api/account/instructions', 'The caller\'s own instructions.'),
  session('PUT', '/api/account/instructions', 'The caller\'s own instructions.'),

  // routes/screenshot-handoff.ts
  session('POST', '/api/account/pending-screenshot', 'A screenshot the caller\'s own session parked in memory, gone when it expires.'),
  session('GET', '/api/account/pending-screenshot/:id', 'A screenshot the caller\'s own session parked in memory, gone when it expires.'),

  // routes/transcribe.ts
  session('GET', '/api/transcribe/status', 'Audio the caller uploads for transcription; nothing is stored against another user.'),
  session('POST', '/api/transcribe', 'Audio the caller uploads for transcription; nothing is stored against another user.'),
  session('GET', '/api/voice/capabilities', 'Whether the hub has a self-hosted TTS endpoint configured; never exposes upstream URLs or API keys.'),
  session('POST', '/api/voice/speak', 'Synthesizes speech for text supplied by the signed-in caller via the configured TTS backend; rate-limited and stores nothing.'),

  // routes/artifacts.ts
  session('GET', '/api/artifacts', 'Artifacts the caller may see — their own, org_editable ones, shared-conversation ones, and standalone ones in projects they can use.'),
  session('POST', '/api/artifacts', 'Artifacts the caller may see — their own, org_editable ones, shared-conversation ones, and standalone ones in projects they can use.'),
  session('POST', '/api/artifacts/import-3d', 'Import a validated .glb/.step/.stp/.stl/.3mf file into a new model3d artifact owned by the signed-in caller in their org.'),
  session('GET', '/api/artifacts/shared/:token', 'An artifact published to the org behind an unexpired share link, for signed-in members only.'),
  session('GET', '/api/artifacts/shared/:token/versions/:version', 'An artifact published to the org behind an unexpired share link, for signed-in members only.'),
  session('GET', '/api/artifacts/shared/:token/export', 'An artifact published to the org behind an unexpired share link, for signed-in members only.'),
  session('GET', '/api/artifacts/shared/:token/blobs/:blobId', 'Org-scoped binary blob referenced by an org-shared model3d artifact version manifest; verifies active share token, org_id, and manifest membership.'),
  session('POST', '/api/artifacts/:id/publish', 'The caller\'s own artifact, published to the org or withdrawn.'),
  session('DELETE', '/api/artifacts/:id/publish', 'The caller\'s own artifact, published to the org or withdrawn.'),
  session('GET', '/api/artifacts/:id', 'Artifacts the caller may see — their own, org_editable ones, shared-conversation ones, and standalone ones in projects they can use.'),
  session('PATCH', '/api/artifacts/:id', 'Rename an artifact the caller may edit (creator or org_editable teammate); toggling orgEditable is creator-only.'),
  session('DELETE', '/api/artifacts/:id', 'Delete the caller\'s own artifact (creator-only even when org_editable is enabled).'),
  session('POST', '/api/artifacts/:id/versions', 'Append a version to an artifact the caller may edit (creator or same-org teammate when org_editable = 1).'),
  session('GET', '/api/artifacts/:id/versions/:version', 'Artifacts the caller may see — their own, org_editable ones, shared-conversation ones, and standalone ones in projects they can use.'),
  session('GET', '/api/artifacts/:id/blobs/:blobId', 'Org-scoped binary blob referenced by a visible model3d artifact version manifest; verifies parent visibility, org_id, and manifest membership.'),
  session('POST', '/api/artifacts/:id/rebuild', 'Re-run a parametric build123d model3d artifact in the sandboxed CAD runner and append a new version (creator or org_editable teammate only).'),
  session('GET', '/api/artifacts/:id/export', 'Artifacts the caller may see — their own, org_editable ones, shared-conversation ones, and standalone ones in projects they can use.'),

  // routes/artifact-collab.ts
  socket('GET', '/api/artifacts/:id/collab', 'Real-time collaborative presence and editing room on a visible artifact, re-authorized periodically so logout, offboarding, deletion, or revoking org_editable closes or downgrades the socket.'),
  session('POST', '/api/artifacts/:id/collab/ai-edit', 'Stream a live virtual AI co-editor edit (cells, 3-way lines, or validated replace) into an editable artifact room with pre-AI checkpointing (creator or org_editable teammate only).'),
  session('GET', '/api/artifacts/:id/comments', 'Anchored inline comments on an artifact the caller may see.'),
  session('POST', '/api/artifacts/:id/comments', 'Add an anchored inline comment or reply on an artifact the caller may see.'),
  session('PATCH', '/api/artifacts/:id/comments/:commentId', 'Resolve/reopen a comment (author or artifact editor) or edit comment text (author only) on a visible artifact.'),
  session('DELETE', '/api/artifacts/:id/comments/:commentId', 'Delete a comment on a visible artifact (comment author or artifact creator only).'),
  session('POST', '/api/artifacts/:id/comments/:commentId/ask-ai', 'Run a targeted @ai patch proposal scoped to the anchored slice on the caller\'s own device/model (comment author or artifact editor).'),
  session('POST', '/api/artifacts/:id/comments/:commentId/apply', 'Apply a stored @ai patch proposal as a new artifact version (creator or org_editable teammate only).'),

  // routes/search.ts
  session('GET', '/api/search', 'Only what the caller may already see: their conversations, shared ones, and projects they can use.'),

  // routes/chat.ts
  session('POST', '/api/conversations/:id/prompt', 'A conversation the caller may see; running a turn still belongs to its creator and their device.'),
  session('POST', '/api/conversations/:id/messages/:messageId/regenerate', 'Messages in the caller\'s own conversation.'),
  session('POST', '/api/conversations/:id/messages/:messageId/branch', 'Non-destructive branch off a user message in the caller\'s own conversation.'),
  session('GET', '/api/conversations/:id/events', 'A conversation the caller may see; running a turn still belongs to its creator and their device.'),
  session('POST', '/api/conversations/:id/permissions/:requestId', 'The live run in the caller\'s own conversation.'),
  session('POST', '/api/conversations/:id/questions/:requestId', 'The live run in the caller\'s own conversation.'),
  session('POST', '/api/conversations/:id/cancel', 'The live run in the caller\'s own conversation.'),

  // routes/ephemeral.ts
  session('POST', '/api/ephemeral/conversations', 'An ephemeral session the caller owns in memory, on their own device.'),
  session('GET', '/api/ephemeral/conversations/:id/messages', 'A conversation the caller created or was shared; continuing a shared one forks it onto their own device.'),
  session('POST', '/api/ephemeral/conversations/:id/prompt', 'A conversation the caller may see; running a turn still belongs to its creator and their device.'),
  session('GET', '/api/ephemeral/conversations/:id/events', 'A conversation the caller may see; running a turn still belongs to its creator and their device.'),
  session('POST', '/api/ephemeral/conversations/:id/permissions/:requestId', 'The live run in the caller\'s own conversation.'),
  session('POST', '/api/ephemeral/conversations/:id/cancel', 'The live run in the caller\'s own conversation.'),
  session('DELETE', '/api/ephemeral/conversations/:id', 'An ephemeral session the caller owns in memory, on their own device.'),

  // routes/members.ts
  session('GET', '/api/members', 'The caller\'s org roster, readable by members because sharing needs a picker; creating a member needs an admin.'),
  session('POST', '/api/members', 'The caller\'s org roster, readable by members because sharing needs a picker; creating a member needs an admin.', ['org-admin']),
  session('POST', '/api/members/invites', 'Invites in the caller\'s org, managed by admins.', ['org-admin']),
  session('GET', '/api/members/invites', 'Invites in the caller\'s org, managed by admins.', ['org-admin']),
  session('DELETE', '/api/members/invites/:id', 'Invites in the caller\'s org, managed by admins.', ['org-admin']),
  session('POST', '/api/members/:userId/password', 'A member of the caller\'s org, recovered through a single-use token that never becomes a session for the admin.', ['org-admin']),
  session('POST', '/api/members/:userId/totp/reset', 'A member of the caller\'s org, recovered through a single-use token that never becomes a session for the admin.', ['org-admin']),
  session('DELETE', '/api/members/:userId/totp', 'A member of the caller\'s org, recovered through a single-use token that never becomes a session for the admin.', ['org-admin']),
  session('PATCH', '/api/members/:userId', 'A member of the caller\'s org, with the org always keeping an owner and offboarding cleaning up behind them.', ['org-admin']),
  session('DELETE', '/api/members/:userId', 'A member of the caller\'s org, with the org always keeping an owner and offboarding cleaning up behind them.', ['org-admin']),

  // routes/checkpoints.ts
  session('GET', '/api/conversations/:id/checkpoints', 'Checkpoints of a conversation the caller created or was shared.'),
  session('GET', '/api/conversations/:id/checkpoints/:checkpointId/changes', 'File contents before and after a reply in the caller\'s own conversation; creator only, not view-only sharees.'),
  session('POST', '/api/conversations/:id/checkpoints/:checkpointId/undo', 'Restores one reply\'s files on the creator\'s device; creator only.'),
  session('POST', '/api/conversations/:id/checkpoints/:checkpointId/rewind', 'A checkpoint in the caller\'s own conversation; rewind touches their device, so view-only sharees don\'t get it.'),

  // routes/outside-access.ts
  session('GET', '/api/account/api-tokens', "The caller's own personal API tokens in this workspace, never the token value."),
  session('POST', '/api/account/api-tokens', "Makes a token for the caller only, after fresh re-authentication.", ['fresh-reauth']),
  session('DELETE', '/api/account/api-tokens/:id', "The caller's own token; any other id is a 404."),
  route('POST', '/api/hub-mcp', 'api-token', "Only the token owner's own chats and the computers that owner may already use, within the token's scopes."),

  // routes/task-webhooks.ts
  session('POST', '/api/scheduled-tasks/:id/webhook', "The caller's own task; creates or replaces its webhook secret."),
  session('DELETE', '/api/scheduled-tasks/:id/webhook', "The caller's own task."),
  route('POST', '/api/hooks/tasks/:id', 'webhook-secret', 'Fires only the task whose secret the caller proves, as its owner, with the body fenced as data.'),

  // routes/scheduled-tasks.ts
  session('GET', '/api/scheduled-tasks', 'The caller\'s own scheduled tasks and their run history, firing as the caller on their device.'),
  session('POST', '/api/scheduled-tasks', 'The caller\'s own scheduled tasks and their run history, firing as the caller on their device.'),
  session('GET', '/api/scheduled-tasks/:id', 'The caller\'s own scheduled tasks and their run history, firing as the caller on their device.'),
  session('PATCH', '/api/scheduled-tasks/:id', 'The caller\'s own scheduled tasks and their run history, firing as the caller on their device.'),
  session('DELETE', '/api/scheduled-tasks/:id', 'The caller\'s own scheduled tasks and their run history, firing as the caller on their device.'),
  session('POST', '/api/scheduled-tasks/:id/run-now', 'The caller\'s own scheduled tasks and their run history, firing as the caller on their device.'),
  session('GET', '/api/scheduled-tasks/:id/runs', 'The caller\'s own scheduled tasks and their run history, firing as the caller on their device.'),

  // routes/research.ts
  session('GET', '/api/research', 'The caller\'s own research runs.'),
  session('POST', '/api/research', 'The caller\'s own research runs.'),
  session('GET', '/api/research/:id', 'The caller\'s own research runs.'),
  session('POST', '/api/research/:id/cancel', 'The caller\'s own research runs.'),
  session('DELETE', '/api/research/:id', 'The caller\'s own research runs.'),

  // routes/activity.ts
  session('GET', '/api/activity', 'The caller\'s own runs only, whatever their role.'),

  // routes/notifications.ts
  session('GET', '/api/notifications', 'The caller\'s own notifications, preferences and push subscriptions.'),
  session('POST', '/api/notifications/read-all', 'The caller\'s own notifications, preferences and push subscriptions.'),
  session('POST', '/api/notifications/:id/read', 'The caller\'s own notifications, preferences and push subscriptions.'),
  session('POST', '/api/notifications/:id/act', 'The caller\'s own notifications, preferences and push subscriptions.'),
  session('GET', '/api/notifications/preferences', 'The caller\'s own notifications, preferences and push subscriptions.'),
  session('PUT', '/api/notifications/preferences', 'The caller\'s own notifications, preferences and push subscriptions.'),
  session('GET', '/api/notifications/push/public-key', 'The caller\'s own notifications, preferences and push subscriptions.'),
  session('POST', '/api/notifications/push/subscriptions', 'The caller\'s own notifications, preferences and push subscriptions.'),
  session('DELETE', '/api/notifications/push/subscriptions', 'The caller\'s own notifications, preferences and push subscriptions.'),

  // routes/offline-queue.ts
  session('GET', '/api/conversations/:id/queued-prompts', 'Queued prompts in a conversation the caller may see.'),
  session('GET', '/api/conversations/:id/queue', 'Queued prompts and worktree-setup hold state for a conversation the caller may see.'),
  session('PATCH', '/api/conversations/:id/queue/:itemId', 'Creator only: edits the prompt text of one of their queued or paused prompts.'),
  session('POST', '/api/conversations/:id/queue/reorder', 'Creator only: reorders all active queued/paused prompts in their conversation.'),
  session('POST', '/api/conversations/:id/queue/hold', 'Creator only: sets or clears a conversation queue hold (e.g. after a failed worktree setup).'),
  session('DELETE', '/api/conversations/:id/queued-prompts/:queueId', 'A queued prompt the caller queued, or a stuck one an org admin cancels without reading the conversation.'),

  // routes/chat.ts
  session('POST', '/api/conversations/:id/queued-prompts/:queueId/send', 'Creator only: stops a live reply and sends one of their queued prompts next.'),
  session('POST', '/api/conversations/:id/queue/:itemId/steer', 'Creator only: promotes a queued prompt to steer/redirect an active run or start next when idle.'),

  // routes/attachments.ts
  session('POST', '/api/conversations/:id/attachments', 'Attachments of a conversation the caller may see, with writes kept to its creator.'),
  session('GET', '/api/conversations/:id/attachments', 'Attachments of a conversation the caller may see, with writes kept to its creator.'),
  session('GET', '/api/conversations/:id/attachments/:attachmentId', 'Attachments of a conversation the caller may see, with writes kept to its creator.'),
  session('DELETE', '/api/conversations/:id/attachments/:attachmentId', 'Attachments of a conversation the caller may see, with writes kept to its creator.'),

  // routes/providers.ts
  session('GET', '/api/providers/presets', 'Curated public provider preset metadata (base URLs, env var hints, capabilities); no secrets.'),
  session('GET', '/api/devices/:deviceId/providers', 'The caller\'s own device through the device-use gate.'),
  session('GET', '/api/devices/:deviceId/health', 'The caller\'s own device through the device-use gate.'),
  session('GET', '/api/devices/:deviceId/agents', 'The device-use gate, and only its owner is told of any agent.'),
  session('GET', '/api/devices/:deviceId/plan-usage', 'The device-use gate; only the owner of the computer is answered.'),
  session('POST', '/api/devices/:deviceId/plan-usage/refresh', 'The device-use gate; only the owner of the computer may probe/refresh plan usage.'),
  session('GET', '/api/providers/credentials', 'Which org provider credentials exist; only admins change them and no secret returns.'),
  session('PUT', '/api/providers/credentials/:provider', 'Which org provider credentials exist; only admins change them and no secret returns.', ['org-admin']),
  session('DELETE', '/api/providers/credentials/:provider', 'Which org provider credentials exist; only admins change them and no secret returns.', ['org-admin']),
  session('POST', '/api/devices/:deviceId/providers/credentials/:provider/deliver', 'The caller\'s own device; delivery also needs an admin role, so an admin still cannot touch a device they don\'t own.', ['org-admin']),
  session('DELETE', '/api/devices/:deviceId/providers/credentials/:provider/deliver', 'The caller\'s own device; delivery also needs an admin role, so an admin still cannot touch a device they don\'t own.', ['org-admin']),

  // routes/local-providers.ts
  session('GET', '/api/devices/:deviceId/local-providers', 'Local providers on the caller\'s own device; changing or delivering one also needs an admin role, and keys never return.'),
  session('PUT', '/api/devices/:deviceId/local-providers/:provider', 'Local providers on the caller\'s own device; changing or delivering one also needs an admin role, and keys never return.', ['org-admin']),
  session('DELETE', '/api/devices/:deviceId/local-providers/:provider', 'Local providers on the caller\'s own device; changing or delivering one also needs an admin role, and keys never return.', ['org-admin']),
  session('POST', '/api/devices/:deviceId/local-providers/:provider/deliver', 'Local providers on the caller\'s own device; changing or delivering one also needs an admin role, and keys never return.', ['org-admin']),
  session('DELETE', '/api/devices/:deviceId/local-providers/:provider/deliver', 'Local providers on the caller\'s own device; changing or delivering one also needs an admin role, and keys never return.', ['org-admin']),
  session('POST', '/api/devices/:deviceId/local-providers/:provider/discover', 'Local providers on the caller\'s own device; changing or delivering one also needs an admin role, and keys never return.', ['org-admin']),
  session('POST', '/api/devices/:deviceId/local-providers/scan', 'Button-triggered fixed-port model-server scan on the caller\'s own device (hub loopback, paired device hosts, and online Tailscale peers); audited, saves nothing.'),

  // routes/mcp.ts
  session('GET', '/api/mcp/servers', 'The org MCP catalogue, readable by members and changed only by admins, with sealed values never returning.'),
  session('GET', '/api/mcp/hosted/status', 'Status of hub-hosted MCP servers in the caller\'s org plus Docker availability, readable by any org member.'),
  session('GET', '/api/mcp/permit-devices', 'Workspace open-terminal devices with owner name/email for admin MCP device-permit selection; owners/admins only.', ['org-admin']),
  session('PUT', '/api/mcp/servers/:name', 'The org MCP catalogue, readable by members and changed only by admins, with sealed values never returning.', ['org-admin']),
  session('POST', '/api/mcp/servers/:name/test-hosted', 'Spawn or reuse the caller\'s isolated hub-hosted MCP worker to verify initialize and tools/list; owners/admins only.', ['org-admin']),
  session('PUT', '/api/mcp/servers/:name/device-permits', 'Update org-wide vs per-device permit scope for an MCP server and revoke unpermitted devices; owners/admins only.', ['org-admin']),
  session('PUT', '/api/mcp/servers/:name/bundle', 'Upload a validated .mcpb ZIP archive bundle (up to 25 MiB) for an org MCP server; owners/admins only.', ['org-admin']),
  session('DELETE', '/api/mcp/servers/:name/bundle', 'Delete the stored .mcpb ZIP archive bundle from an org MCP server; owners/admins only.', ['org-admin']),
  session('DELETE', '/api/mcp/servers/:name', 'The org MCP catalogue, readable by members and changed only by admins, with sealed values never returning.', ['org-admin']),
  session('GET', '/api/devices/:deviceId/mcp', 'The caller\'s own device through the device-use gate.'),
  session('PUT', '/api/devices/:deviceId/mcp/selection', 'The caller\'s own device through the device-use gate.'),
  session('POST', '/api/devices/:deviceId/mcp/:name/deliver', 'The caller\'s own device; delivery also needs an admin role, so an admin still cannot touch a device they don\'t own.', ['org-admin']),
  session('DELETE', '/api/devices/:deviceId/mcp/:name/deliver', 'The caller\'s own device; delivery also needs an admin role, so an admin still cannot touch a device they don\'t own.', ['org-admin']),
  session('POST', '/api/devices/:deviceId/mcp/sync', 'The caller\'s own device through the device-use gate.'),
  session('POST', '/api/devices/:deviceId/mcp/servers/:name/enable', 'One-click enable of an approved org MCP extension on the caller\'s own open-terminal device (optional personal credentials, consent binding, and sync).'),
  session('POST', '/api/devices/:deviceId/mcp/servers/:name/check', 'Connects once, from the caller\'s own device, to an enabled org MCP server permitted there and lists its tools; uses only the caller\'s personal credentials and switches nothing on.'),
  session('GET', '/api/account/mcp-credentials', 'The caller\'s own sealed MCP credentials, which nobody reads back.'),
  session('PUT', '/api/account/mcp-credentials/:name', 'The caller\'s own sealed MCP credentials, which nobody reads back.'),
  session('DELETE', '/api/account/mcp-credentials/:name', 'The caller\'s own sealed MCP credentials, which nobody reads back.'),

  // routes/org-skills.ts
  session('GET', '/api/account/org-skills-settings', 'The caller\'s own skill choices in their org.'),
  session('PUT', '/api/account/org-skills-settings', 'The caller\'s own skill choices in their org.'),
  session('GET', '/api/org/skills', 'The caller\'s org catalogue, readable by members and changed only by admins.'),
  session('PUT', '/api/org/skills/:slug', 'The caller\'s org catalogue, readable by members and changed only by admins.', ['org-admin']),
  session('DELETE', '/api/org/skills/:slug', 'The caller\'s org catalogue, readable by members and changed only by admins.', ['org-admin']),
  session('POST', '/api/org/skills/import-bundle', 'A skill bundle imported into the caller\'s org catalogue by an admin.', ['org-admin']),
  session('POST', '/api/devices/:deviceId/skills/sync', 'The caller\'s own device through the device-use gate.'),
  session('GET', '/api/org/plugins', 'The caller\'s org catalogue, readable by members and changed only by admins.'),
  session('PUT', '/api/org/plugins/:slug', 'The caller\'s org catalogue, readable by members and changed only by admins.', ['org-admin']),
  session('DELETE', '/api/org/plugins/:slug', 'The caller\'s org catalogue, readable by members and changed only by admins.', ['org-admin']),

  // routes/org-import.ts
  session('POST', '/api/org/import/preview', 'Reads a public GitHub link or a pasted skill for an admin, compared with the caller\'s org catalogue; saves nothing.', ['org-admin']),
  session('POST', '/api/org/import', 'Saves the skills and plugin an admin just reviewed into the caller\'s org catalogue.', ['org-admin']),

  // routes/org-governance.ts
  session('GET', '/api/org/governance', 'The caller\'s org policy; members see the fields that govern them and admins change the rest.'),
  session('GET', '/api/org/governance/siem-delivery', 'SIEM delivery health for the caller\'s org, which describes its security plumbing.', ['org-admin']),
  session('PUT', '/api/org/governance', 'The caller\'s org policy; members see the fields that govern them and admins change the rest.', ['org-admin']),
  session('GET', '/api/org/governance/sso-readiness', 'The caller\'s org policy; members see the fields that govern them and admins change the rest.', ['org-admin']),
  session('POST', '/api/org/governance/archive-retention', 'The caller\'s org policy; members see the fields that govern them and admins change the rest.', ['org-admin']),

  // routes/legal.ts
  publicRoute('GET', '/api/legal/documents', 'The licence and terms themselves, public because consent needs the text first.'),
  session('GET', '/api/account/legal-acceptance', 'The caller\'s own terms acceptance.', ['legal-exempt']),
  session('POST', '/api/account/legal-acceptance', 'The caller\'s own terms acceptance.', ['legal-exempt']),

  // routes/scim.ts
  session('GET', '/api/org/scim/tokens', 'SCIM token metadata for the caller\'s org; minting one needs fresh re-authentication and the secret shows once.', ['org-admin']),
  session('POST', '/api/org/scim/tokens', 'SCIM token metadata for the caller\'s org; minting one needs fresh re-authentication and the secret shows once.', ['org-admin', 'fresh-reauth']),
  session('DELETE', '/api/org/scim/tokens/:id', 'SCIM token metadata for the caller\'s org; minting one needs fresh re-authentication and the secret shows once.', ['org-admin']),
  session('GET', '/api/org/scim/groups', 'SCIM groups in the caller\'s org and the roles admins map them to.', ['org-admin']),
  session('PATCH', '/api/org/scim/groups/:id', 'SCIM groups in the caller\'s org and the roles admins map them to.', ['org-admin']),
  scim('GET', '/api/scim/v2/ServiceProviderConfig', 'The SCIM surface description for the org whose token called.'),
  scim('GET', '/api/scim/v2/ResourceTypes', 'The SCIM surface description for the org whose token called.'),
  scim('GET', '/api/scim/v2/Schemas', 'The SCIM surface description for the org whose token called.'),
  scim('GET', '/api/scim/v2/Users', 'People in the org whose token called, with owners and instance admins protected from deprovisioning.'),
  scim('GET', '/api/scim/v2/Users/:id', 'People in the org whose token called, with owners and instance admins protected from deprovisioning.'),
  scim('POST', '/api/scim/v2/Users', 'People in the org whose token called, with owners and instance admins protected from deprovisioning.'),
  scim('PUT', '/api/scim/v2/Users/:id', 'People in the org whose token called, with owners and instance admins protected from deprovisioning.'),
  scim('PATCH', '/api/scim/v2/Users/:id', 'People in the org whose token called, with owners and instance admins protected from deprovisioning.'),
  scim('DELETE', '/api/scim/v2/Users/:id', 'People in the org whose token called, with owners and instance admins protected from deprovisioning.'),
  scim('GET', '/api/scim/v2/Groups', 'Groups in the org whose token called; group touches never silently demote a manually appointed admin.'),
  scim('GET', '/api/scim/v2/Groups/:id', 'Groups in the org whose token called; group touches never silently demote a manually appointed admin.'),
  scim('POST', '/api/scim/v2/Groups', 'Groups in the org whose token called; group touches never silently demote a manually appointed admin.'),
  scim('PUT', '/api/scim/v2/Groups/:id', 'Groups in the org whose token called; group touches never silently demote a manually appointed admin.'),
  scim('PATCH', '/api/scim/v2/Groups/:id', 'Groups in the org whose token called; group touches never silently demote a manually appointed admin.'),
  scim('DELETE', '/api/scim/v2/Groups/:id', 'Groups in the org whose token called; group touches never silently demote a manually appointed admin.'),

  // routes/totp.ts
  session('GET', '/api/account/totp', 'The caller\'s own second factor, changed only after proving the current credentials.'),
  session('POST', '/api/account/totp/setup', 'The caller\'s own second factor, changed only after proving the current credentials.'),
  session('POST', '/api/account/totp/enable', 'The caller\'s own second factor, changed only after proving the current credentials.'),
  session('POST', '/api/account/totp/disable', 'The caller\'s own second factor, changed only after proving the current credentials.'),

  // routes/diagnostics.ts
  session('GET', '/api/org/diagnostics', 'Secret-free counts and posture for the caller\'s org, for org or instance admins.'),

  // routes/terminal.ts
  socket('GET', '/api/terminals/:deviceId', 'The caller\'s own device, re-authorized on a timer so logout, removal or disconnect closes an open terminal.'),

  // routes/browser.ts
  session('POST', '/api/devices/:id/browser/sessions', 'Browser tabs on the caller\'s own device.'),
  session('DELETE', '/api/devices/:id/browser/sessions/:sessionId', 'Browser tabs on the caller\'s own device.'),

  // routes/desktop.ts
  session('GET', '/api/devices/:id/desktop/status', 'The caller\'s own device through the device-use gate.'),
  session('GET', '/api/devices/:id/desktop/screenshot', 'The caller\'s own device through the device-use gate.'),
  session('POST', '/api/devices/:id/desktop/actions', 'The caller\'s own device through the device-use gate.'),

  // routes/computer-use.ts
  route('DELETE', '/api/computer-use/mcp', 'computer-use-grant', 'The run-scoped grant the agent presents; every tool call re-checks the device gate for the grant\'s user.', ['legal-exempt']),
  route('POST', '/api/computer-use/mcp', 'computer-use-grant', 'The run-scoped grant the agent presents; every tool call re-checks the device gate for the grant\'s user.', ['legal-exempt']),

  // routes/connector-mcp-proxy.ts
  route('DELETE', '/api/connectors/mcp', 'computer-use-grant', 'Run-scoped bearer grant revoking the hub-terminated Activepieces / OAuth connector MCP handle.'),
  route('POST', '/api/connectors/mcp', 'computer-use-grant', 'Run-scoped bearer grant for hub-terminated Activepieces / OAuth connectors; raw tokens stay sealed on the hub and write actions require live chat approval.'),

  // routes/desktop-stream.ts
  socket('GET', '/api/devices/:id/desktop/stream', 'The caller\'s own device, re-authorized on a timer so logout, removal or disconnect closes an open stream.'),

  // routes/node-tunnel.ts
  route('GET', '/api/nodes/tunnel', 'device-tunnel', 'Outbound workstation reverse tunnel authenticated via X-MoreHelm-Device-Id + Bearer tunnel token verified against tunnelSecretHash; enforces membership, disconnect state, and owner legal acceptance.', ['legal-exempt'], true),
  session('POST', '/api/devices/:id/enable-tunnel', 'Owner-only in-place migration of an existing Direct open-terminal device to outbound tunnel transport; preserves deviceId and returns a one-time tunnel token.'),
  session('POST', '/api/devices/:id/rotate-tunnel-token', 'Owner-only rotation of an outbound tunnel device\'s secret; disconnects any live tunnel with 4003 and returns a one-time replacement token.'),

  // app.ts
  session('GET', '/api/usage', 'Usage in the caller\'s org, narrowed to a conversation only when the caller may see that conversation.'),
  session('GET', '/api/conversations/:id/context', 'The last recorded run\'s context reading in a conversation the caller created or was shared; a stranger gets the same 404 as for a missing one.'),
  session('GET', '/api/conversations/:id/context/inspector', 'Named context-block snapshots and diff for a conversation the caller created or was shared; metadata and estimates only, no secrets.'),
  session('POST', '/api/conversations/:id/context/preview', 'Preview assembled context blocks for the caller\'s own conversation without saving or starting a run.'),
  session('PUT', '/api/conversations/:id/steering-note', 'Set or clear the pinned end-of-prompt steering note on the caller\'s own conversation.'),

  // routes/activepieces.ts
  session('GET', '/api/activepieces', 'Org Activepieces config (no secrets) and the caller\'s own connection status (tokens never return).'),
  session('PUT', '/api/activepieces/config', 'Configure the workspace\'s self-hosted Activepieces base URL and enabled flag; org owners/admins only.', ['org-admin']),
  session('PUT', '/api/activepieces/connection', 'Save the caller\'s own Activepieces MCP endpoint URL and sealed bearer token.'),
  session('DELETE', '/api/activepieces/connection', 'Remove the caller\'s own Activepieces MCP connection and sealed token.'),
  session('POST', '/api/activepieces/connection/probe', 'Probe the caller\'s own Activepieces MCP endpoint via JSON-RPC tools/list and classify tools read/write.'),

  // routes/tool-search.ts
  session('POST', '/api/conversations/:id/tools/search', 'Search and budget the caller\'s own Activepieces tools for a conversation; creator-only, Plan mode forces read-only.'),

  // routes/mcp-import.ts
  session('POST', '/api/mcp/import/preview', 'Validate pasted mcpServers JSON or .mcpb manifest without saving or executing; org owners/admins only.', ['org-admin']),

  // routes/web-search.ts
  session('GET', '/api/web-search/settings', 'Read which built-in web search provider is configured for the org; API keys never return.'),
  session('PUT', '/api/web-search/settings', 'Configure SearXNG / Brave / Tavily web search for the org; owners/admins only, API key sealed.', ['org-admin']),
  session('POST', '/api/web-search', 'Query the configured built-in web search provider; returns 503 when disabled, audited without raw query text.'),
  route('DELETE', '/api/web-search/mcp', 'computer-use-grant', 'Run-scoped bearer grant revoking the agent\'s web-search MCP handle.'),
  route('POST', '/api/web-search/mcp', 'computer-use-grant', 'Run-scoped bearer grant for agent web search; re-checks membership, enabled settings, and daily quota on every tool call.'),

  // routes/oauth-connectors.ts
  session('GET', '/api/oauth-connectors', 'List org-managed OAuth apps (no secrets) and the caller\'s own connection status.'),
  session('POST', '/api/oauth-connectors/apps', 'Create an org-managed OAuth 2.1 + PKCE connector app; owners/admins only.', ['org-admin']),
  session('POST', '/api/oauth-connectors/register-mcp', 'Discover and register a Remote MCP OAuth 2.1 client via RFC 9728/8414/7591 DCR; owners/admins only, rate-limited, SSRF-hardened, and audited.', ['org-admin']),
  session('PUT', '/api/oauth-connectors/apps/:id', 'Update an org-managed OAuth connector app; owners/admins only.', ['org-admin']),
  session('DELETE', '/api/oauth-connectors/apps/:id', 'Delete an org-managed OAuth connector app; owners/admins only.', ['org-admin']),
  session('POST', '/api/oauth-connectors/apps/:id/connect', 'Start a PKCE S256 OAuth authorization flow bound to the signed-in caller.'),
  session('GET', '/api/oauth-connectors/callback', 'Session-bound OAuth callback exchanging an authorization code for sealed per-user tokens.'),
  session('DELETE', '/api/oauth-connectors/apps/:id/connection', 'Disconnect and delete the caller\'s own sealed OAuth tokens for an app.'),
  session('DELETE', '/api/oauth-connectors/apps/:id/connections/:userId', 'Disconnect and delete a member\'s sealed OAuth tokens for an org app; owners/admins only, disconnect-only (never reads tokens).', ['org-admin']),
  // routes/oauth-device-flow.ts
  session('POST', '/api/oauth-connectors/apps/:id/device/start', 'Start a GitHub OAuth 2.0 Device Flow (RFC 8628) bound to the signed-in caller; keeps device_code server-side.'),
  session('POST', '/api/oauth-connectors/apps/:id/device/poll', 'Poll a caller-owned GitHub Device Flow session and seal tokens on approval.'),
  session('POST', '/api/oauth-connectors/github/device/quick-start', 'Start GitHub Device Flow using an enabled GitHub app or hub MOREHELM_GITHUB_DEVICE_CLIENT_ID.'),

  // routes/pending-slices.ts
  session('GET', '/api/projects/:projectId/knowledge', 'Knowledge entries of a project the caller can use.'),
  session('POST', '/api/projects/:projectId/knowledge', 'Create a knowledge entry in a project the caller can edit; capped and audited.'),
  session('DELETE', '/api/projects/:projectId/knowledge/:entryId', 'Delete a knowledge entry in a project the caller can edit; audited.'),
  session('PUT', '/api/conversations/:id/messages/:messageId/hidden', 'Toggle hidden_from_context on a message in the caller\'s own conversation; creator-only and audited.'),
  session('GET', '/api/memories/summaries', 'List the caller\'s own immutable rolling memory summary versions in their org.'),
  session('POST', '/api/memories/summaries', 'Append a new immutable rolling memory summary version for the caller; refuses edits when latest version is frozen.'),
  session('PUT', '/api/memories/summaries/:id/freeze', 'Freeze or unfreeze one of the caller\'s own rolling memory summary versions.'),
  session('DELETE', '/api/memories/summaries/:id', 'Delete one of the caller\'s own rolling memory summary versions; strictly owner-scoped.'),
  session('GET', '/api/assistants', 'List the caller\'s own saved assistants and org-shared assistants in their org.'),
  session('POST', '/api/assistants', 'Create a saved assistant owned by the caller in their org.'),
  session('GET', '/api/assistants/:id/export', 'Export a saved assistant the caller owns or that is org-shared, with private fields stripped.'),
  session('POST', '/api/assistants/import/preview', 'Preview and sanitize a pasted assistant bundle JSON without saving or executing.'),
  session('DELETE', '/api/assistants/:id', 'Delete a saved assistant owned by the caller; owner-only.'),

  // routes/quota.ts
  session('GET', '/api/usage/quota', 'The caller\'s org quota, readable by members and set by admins.'),
  session('GET', '/api/usage/summary', 'The caller\'s own usage, widened to org aggregates only for admins.'),
  session('PUT', '/api/usage/quota', 'The caller\'s org quota, readable by members and set by admins.', ['org-admin']),
  session('GET', '/api/usage/member-quotas', 'List per-member monthly token quota overrides and current-month usage for the caller\'s org; owners/admins only.', ['org-admin']),
  session('PUT', '/api/usage/member-quotas/:userId', 'Set or clear an individual member\'s monthly token quota override in the caller\'s org; owners/admins only.', ['org-admin']),

  // routes/shared-models.ts
  session('GET', '/api/shared-models', 'List workspace-shared model endpoints (admins see all with config; members see only enabled endpoints authorized for all members or their groups, with upstream URL redacted).'),
  session('PUT', '/api/shared-models/:slug', 'Create or update an org-shared model endpoint and visibility/group rules; org owners/admins only, upstream API key sealed.', ['org-admin']),
  session('DELETE', '/api/shared-models/:slug', 'Delete an org-shared model endpoint and revoke its live proxy grants; org owners/admins only.', ['org-admin']),
  session('POST', '/api/shared-models/:slug/discover', 'Probe models on a configured org-shared model endpoint; org owners/admins only.', ['org-admin']),
  session('GET', '/api/org/groups', 'List workspace groups (manual and SCIM-synced) and their members; org owners/admins only.', ['org-admin']),
  session('POST', '/api/org/groups', 'Create a manual workspace group for shared model scoping; org owners/admins only.', ['org-admin']),
  session('PUT', '/api/org/groups/:id/members', 'Replace membership of a manual workspace group and revoke removed users\' shared-model grants; org owners/admins only.', ['org-admin']),
  session('DELETE', '/api/org/groups/:id', 'Delete a manual workspace group and scrub it from shared-model visibility lists; org owners/admins only.', ['org-admin']),
  route('GET', '/api/shared-models/:slug/v1/models', 'computer-use-grant', 'Run-scoped bearer grant for hub-proxied shared model listing; live re-checks membership, recovery, terms, enabled state, and group visibility.'),
  route('POST', '/api/shared-models/:slug/v1/chat/completions', 'computer-use-grant', 'Run-scoped bearer grant for hub-proxied shared model chat completions; upstream API key stays sealed in hub memory.'),
  route('POST', '/api/shared-models/:slug/v1/responses', 'computer-use-grant', 'Run-scoped bearer grant for hub-proxied shared model responses; upstream API key stays sealed in hub memory.'),

  // routes/browser-bridge.ts
  session('GET', '/api/browser-bridge/tokens', 'List the caller\'s own Chrome extension pairing tokens (metadata only, never plaintext or hashes).'),
  session('POST', '/api/browser-bridge/tokens', 'Mint a one-time shown ovk_ext_ pairing token for the signed-in caller\'s Chrome extension.'),
  session('DELETE', '/api/browser-bridge/tokens/:id', 'Immediately revoke one of the caller\'s own Chrome extension pairing tokens and drop its live relay state.'),
  session('GET', '/api/browser-bridge/status', 'Live online status and explicitly user-approved Chrome tabs for the signed-in caller\'s paired extension.'),
  route('POST', '/api/browser-bridge/extension/heartbeat', 'computer-use-grant', 'Extension relay authenticated via ovk_ext_ SHA-256 hash + live membership/recovery check; updates approved tabs and presence.'),
  route('GET', '/api/browser-bridge/extension/poll', 'computer-use-grant', 'Extension relay authenticated via ovk_ext_ SHA-256 hash + live membership/recovery check; long-polls/SSEs pending tool commands.'),
  route('POST', '/api/browser-bridge/extension/result', 'computer-use-grant', 'Extension relay authenticated via ovk_ext_ SHA-256 hash + live membership/recovery check; submits bounded command results.'),
  route('DELETE', '/api/browser-bridge/mcp', 'computer-use-grant', 'Run-scoped bearer grant revoking the agent\'s morehelm-chrome MCP handle.'),
  route('POST', '/api/browser-bridge/mcp', 'computer-use-grant', 'Run-scoped bearer grant for morehelm-chrome MCP tools; enforces approved tabs, Plan mode, live chat write approval, and untrusted framing.'),

  // routes/cad.ts
  route('DELETE', '/api/cad/mcp', 'computer-use-grant', 'Run-scoped bearer grant revoking the agent\'s morehelm-cad MCP handle.'),
  route('POST', '/api/cad/mcp', 'computer-use-grant', 'Run-scoped bearer grant for morehelm-cad MCP tools (cad_run_build123d, cad_ingest_model); live re-checks membership, recovery, terms, conversation ownership, and device access.'),

  // routes/agent-browser.ts
  session('GET', '/api/agent-browser/availability', 'Report whether a local Chromium/Chrome/Edge/Brave binary is available for the built-in Agent Browser (never exposes binary paths).'),
  session('GET', '/api/agent-browser/sessions', 'List the signed-in caller\'s own active ephemeral Agent Browser sessions.'),
  session('POST', '/api/agent-browser/sessions', 'Launch an isolated ephemeral Agent Browser session owned strictly by the signed-in caller (rate-limited, SSRF-guarded).'),
  session('GET', '/api/agent-browser/sessions/:id', 'Read metadata and takeover state for one of the caller\'s own Agent Browser sessions.'),
  session('GET', '/api/agent-browser/sessions/:id/stream', 'Authenticated SSE live viewport screencast, cursor, and status stream for one of the caller\'s own Agent Browser sessions.'),
  session('POST', '/api/agent-browser/sessions/:id/navigate', 'Navigate one of the caller\'s own Agent Browser sessions after SSRF and scheme validation.'),
  session('POST', '/api/agent-browser/sessions/:id/nav-action', 'Navigate back, forward, or reload inside one of the caller\'s own Agent Browser sessions.'),
  session('POST', '/api/agent-browser/sessions/:id/takeover', 'Transfer live control of one of the caller\'s own Agent Browser sessions to the human user.'),
  session('POST', '/api/agent-browser/sessions/:id/handback', 'Hand live control of one of the caller\'s own Agent Browser sessions back to the agent and wake any pending takeover request.'),
  session('POST', '/api/agent-browser/sessions/:id/input', 'Forward human mouse, wheel, keyboard, or text input into one of the caller\'s own Agent Browser sessions while in human takeover mode.'),
  session('GET', '/api/agent-browser/sessions/:id/console', 'Read recent ephemeral console messages for one of the caller\'s own Agent Browser sessions.'),
  session('DELETE', '/api/agent-browser/sessions/:id', 'Close one of the caller\'s own Agent Browser sessions, terminate its browser process, and wipe its temp profile.'),
  route('DELETE', '/api/agent-browser/mcp', 'computer-use-grant', 'Run-scoped bearer grant revoking the agent\'s morehelm-browser MCP handle.'),
  route('POST', '/api/agent-browser/mcp', 'computer-use-grant', 'Run-scoped bearer grant for morehelm-browser MCP tools; enforces SSRF guard, Plan mode, password refusal, untrusted framing, and ephemeral-only storage.'),
]
