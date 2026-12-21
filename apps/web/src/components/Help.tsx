import { useState } from 'react'
import type { ReactNode } from 'react'
import { Banner } from '../ui/index.js'
import { Hint } from './Hint.js'
import { GuidesAndAdvisor } from './GuidesAndAdvisor.js'

/**
 * Panes the help pane may switch the shell to. `audit`/`settings` are
 * owner/admin-gated by the caller.
 */
export type HelpPane = 'workspaces' | 'audit' | 'settings'

export interface HelpPanelProps {
  onClose: () => void
  /** Switch the shell to another pane ("Open Workspaces", "Open Settings"). */
  onOpenPane?: (pane: HelpPane) => void
  /** Open the dedicated Devices view (and reveal the add/pair workflow). */
  onShowDevices?: () => void
  /**
   * Whether the signed-in member may open Audit/Settings. Help itself is always
   * available; this only decides whether the shortcuts render as buttons or as
   * an "owners and admins" note.
   */
  canViewAdmin?: boolean
}

/** Jump sections rendered in the pane (also used for the top chips). */
const HELP_SECTIONS = [
  { id: 'help-guides', label: 'Searchable guides' },
  { id: 'help-ai-advisor', label: 'AI security advisor' },
  { id: 'help-checklist', label: 'Setup checklist' },
  { id: 'help-where', label: 'What lives where' },
  { id: 'help-remote', label: 'Remote computers' },
  { id: 'help-workspaces', label: 'Workspaces & SSO' },
  { id: 'help-trouble', label: 'Troubleshooting' },
] as const

/** Repo guide for the remote-computer setup. */
const ADD_COMPUTERS_DOC_URL =
  'https://github.com/hzumbru1/overseeker/blob/main/docs/add-computers.md'

/** Where the setup checklist ticks are remembered between visits. */
const CHECKLIST_STORAGE_KEY = 'overseeker.help.checklist.v1'

type ChecklistState = Record<string, boolean>

/**
 * "Setup & help" pane: setup checklist, a map of where each feature lives, a
 * copy-paste quickstart for adding a remote computer (macOS/Linux and Windows),
 * hints about workspaces, SSO and model providers, and troubleshooting.
 *
 * Always reachable from Help & legal (?) in the sidebar footer (or Cmd/Ctrl+K)
 * and not role-gated: every member can read every step, while actions that need
 * owner/admin privileges render as a note instead of a button.
 */
export function HelpPanel({
  onClose,
  onOpenPane,
  onShowDevices,
  canViewAdmin = false,
}: HelpPanelProps) {
  const [checked, setChecked] = useState<ChecklistState>(readChecklist)

  function toggleStep(id: string) {
    setChecked((current) => {
      const next = { ...current, [id]: !current[id] }
      writeChecklist(next)
      return next
    })
  }

  function resetChecklist() {
    setChecked({})
    writeChecklist({})
  }

  const doneCount = CHECKLIST_IDS.filter((id) => checked[id] === true).length
  const progress = Math.round((doneCount / CHECKLIST_IDS.length) * 100)

  /** Admin shortcut: a real button when allowed, otherwise a short note. */
  function adminAction(pane: Exclude<HelpPane, 'workspaces'>, label: string): ReactNode {
    if (!onOpenPane) return null
    if (!canViewAdmin) {
      return <span className="muted small">Owners and admins only — ask an owner to do this.</span>
    }
    return (
      <button
        type="button"
        className="ghost small"
        title={`Open the ${pane === 'audit' ? 'audit log' : 'workspace settings'} pane`}
        onClick={() => onOpenPane(pane)}
      >
        {label}
      </button>
    )
  }

  return (
    <section className="drawer help-drawer" aria-label="Setup and help">
      <div className="drawer-header view-header">
        <strong>Setup &amp; help</strong>
        <span className="muted small">start here — setup, remote computers, troubleshooting</span>
        <span className="spacer" />
        <button type="button" className="ghost" onClick={onClose}>
          Close
        </button>
      </div>

      <div className="help-body">
        <nav className="help-toc" aria-label="Help sections">
          {HELP_SECTIONS.map((section) => (
            <button
              key={section.id}
              type="button"
              className="help-toc-chip"
              onClick={() => jumpToSection(section.id)}
            >
              {section.label}
            </button>
          ))}
        </nav>

        <Banner tone="warn">
          <strong>Early Alpha:</strong> Overseeker is a very early-stage project under active
          development. Expect rough edges and rapid changes — keep backups before upgrading.
        </Banner>

        <p className="help-intro">
          Overseeker has no separate admin console: open <strong>Devices</strong> in the left
          sidebar to pair and manage computers, open <strong>Settings</strong> or{' '}
          <strong>Account</strong> in the sidebar footer for providers, members, and security, and
          pick your computer, model, and mode directly in the bottom bar of the chat composer. Work
          down the checklist once, then come back here when something does not connect.
        </p>

        <GuidesAndAdvisor canViewAdmin={canViewAdmin} />

        {/* ------------------------------------------------------ checklist -- */}
        <section className="help-section" id="help-checklist" aria-labelledby="help-checklist-title">
          <h3 className="help-section-title" id="help-checklist-title">
            Setup checklist
          </h3>
          <div className="help-progress">
            <span className="small">
              {doneCount} of {CHECKLIST_IDS.length} steps done
            </span>
            {doneCount > 0 ? (
              <button
                type="button"
                className="ghost small"
                title="Clear every tick (nothing is changed on the server)"
                onClick={resetChecklist}
              >
                Reset
              </button>
            ) : null}
          </div>
          <div
            className="help-progress-bar"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={CHECKLIST_IDS.length}
            aria-valuenow={doneCount}
            aria-label="Setup progress"
          >
            <span style={{ width: `${progress}%` }} />
          </div>

          <ol className="help-checklist">
            <li className={checked.addComputer ? 'help-step done' : 'help-step'}>
              <label className="help-check">
                <input
                  type="checkbox"
                  checked={checked.addComputer === true}
                  onChange={() => toggleStep('addComputer')}
                />
                <span className="help-check-title">Add a computer</span>
              </label>
              <p className="help-step-body">
                Install <Hint text="Open Terminal is the small service that gives Overseeker a shell, file browser, browser and desktop on a machine. The hub install already runs one on this server, but it is not registered as a device automatically.">Open Terminal</Hint> in{' '}
                <code>node</code> mode on every <em>remote</em> machine Overseeker should control.
                The easy path is pairing: Devices → Add device → <strong>Pair a new node</strong>{' '}
                shows a one-line command to run on that machine — it installs Open Terminal and
                registers the device here automatically, no form to fill in.
                The hub's own computer is not added as a device by the install: an owner or admin
                should register its Open Terminal as an <code>open-terminal</code> device at{' '}
                <code>http://127.0.0.1:18080</code> instead of installing <code>node</code> mode
                again or using a direct local shell (see below).
              </p>
              {onShowDevices ? (
                <div className="help-step-actions">
                  <button
                    type="button"
                    className="ghost small"
                    title="Open the Devices view"
                    onClick={onShowDevices}
                  >
                    Open Devices
                  </button>
                </div>
              ) : null}
            </li>

            <li className={checked.registerDevice ? 'help-step done' : 'help-step'}>
              <label className="help-check">
                <input
                  type="checkbox"
                  checked={checked.registerDevice === true}
                  onChange={() => toggleStep('registerDevice')}
                />
                <span className="help-check-title">Register it in Devices</span>
              </label>
              <p className="help-step-body">
                Pairing (above) registers the device for you. To register by hand instead, an
                owner or admin uses Devices → Add manually: name, kind <code>open-terminal</code>, the{' '}
                <strong>Base URL</strong> from the installer (for example{' '}
                <code>http://&lt;tailscale-ip&gt;:18080</code>) and the
                device{' '}
                <Hint text="The token is Open Terminal's API key. It is stored write-only on the server and never shown in the browser again. Owners/admins can use Devices → Edit: leave the token blank to keep the current one, or paste a new token to replace it.">
                  token
                </Hint>
                . The panes enable once a Base URL is stored; the token is what authenticates the hub
                to Open Terminal.
              </p>
            </li>

            <li className={checked.workspace ? 'help-step done' : 'help-step'}>
              <label className="help-check">
                <input
                  type="checkbox"
                  checked={checked.workspace === true}
                  onChange={() => toggleStep('workspace')}
                />
                <span className="help-check-title">Create or link a workspace</span>
              </label>
              <p className="help-step-body">
                <strong>Workspaces</strong> are the OpenChamber links that sit beside Overseeker.
                Provision an Overseeker-managed OpenChamber (the password is shown once), or add an
                existing app by URL. This is separate from Devices: a workspace is not a machine
                you remote-control.
              </p>
              {onOpenPane ? (
                <div className="help-step-actions">
                  <button
                    type="button"
                    className="ghost small"
                    title="Open the Workspaces pane"
                    onClick={() => onOpenPane('workspaces')}
                  >
                    Open Workspaces
                  </button>
                </div>
              ) : null}
            </li>

            <li className={checked.members ? 'help-step done' : 'help-step'}>
              <label className="help-check">
                <input
                  type="checkbox"
                  checked={checked.members === true}
                  onChange={() => toggleStep('members')}
                />
                <span className="help-check-title">Invite members</span>
              </label>
              <p className="help-step-body">
                Settings → <strong>People</strong> (owners and admins) adds a teammate with a
                temporary password or invite link. Share it directly — it is never shown again. Each
                member registers and owns their own devices, and can explicitly share read-only or
                full-use access with teammates when needed.
              </p>
              <div className="help-step-actions">{adminAction('settings', 'Open Settings')}</div>
            </li>

            <li className={checked.sso ? 'help-step done' : 'help-step'}>
              <label className="help-check">
                <input
                  type="checkbox"
                  checked={checked.sso === true}
                  onChange={() => toggleStep('sso')}
                />
                <span className="help-check-title">Configure SSO</span>
              </label>
              <p className="help-step-body">
                Settings → <strong>Instance</strong> → OIDC issuer, client ID and client secret. The
                login page shows “Sign in with SSO” once the issuer and client ID are saved. Settings
                is for owners and admins, but the{' '}
                <Hint text="The Instance seat is a server-wide seat, not an org role: it belongs to the first account that ever registered on this deployment. It need not be an org owner, and a later org owner gets 403 and never sees the tab.">
                  Instance tab
                </Hint>{' '}
                only exists for the deployment's instance admin. The{' '}
                <Hint text="This is the callback URL you register at the identity provider. It must match exactly: same scheme, host, port and path, no trailing slash. It defaults to ${PUBLIC_URL}/api/auth/oidc/callback.">
                  redirect URI
                </Hint>{' '}
                must be registered at the identity provider.
              </p>
              <div className="help-step-actions">{adminAction('settings', 'Open Settings')}</div>
            </li>

            <li className={checked.providers ? 'help-step done' : 'help-step'}>
              <label className="help-check">
                <input
                  type="checkbox"
                  checked={checked.providers === true}
                  onChange={() => toggleStep('providers')}
                />
                <span className="help-check-title">Configure model providers</span>
              </label>
              <p className="help-step-body">
                Owners and admins can store sealed cloud API keys or connect local OpenAI-compatible
                model servers (<strong>Unsloth Studio</strong>, Ollama, LM Studio, vLLM) under{' '}
                <strong>Settings → Providers &amp; models</strong>, then choose models right inside
                the chat composer&apos;s bottom bar. External OpenChamber workspaces still manage
                their own providers separately.
              </p>
            </li>

            <li className={checked.review ? 'help-step done' : 'help-step'}>
              <label className="help-check">
                <input
                  type="checkbox"
                  checked={checked.review === true}
                  onChange={() => toggleStep('review')}
                />
                <span className="help-check-title">Review audit and usage</span>
              </label>
              <p className="help-step-body">
                <strong>Usage &amp; quotas</strong> (<strong>Sidebar → More → Usage &amp; quotas</strong>)
                shows token totals, breakdowns, and the workspace monthly token quota;{' '}
                <strong>Audit log</strong> (<strong>Settings → Workspace → Audit log</strong>, owners
                and admins) lists sign-ins, device/conversation creation, chat prompts, quota changes,
                and exports as CSV.
              </p>
              <div className="help-step-actions">{adminAction('audit', 'Open Audit')}</div>
            </li>
          </ol>
        </section>

        {/* -------------------------------------------------------- where ---- */}
        <section className="help-section" id="help-where" aria-labelledby="help-where-title">
          <h3 className="help-section-title" id="help-where-title">
            What lives where
          </h3>
          <p className="help-section-intro">
            Most confusion comes from mixing up <strong>Devices</strong> (remote control of a
            machine) and <strong>Workspaces</strong> (links to the chat/agent apps beside
            Overseeker). They are not the same thing and neither is managed by the other.
          </p>
          <div className="help-table-wrap">
            <table className="help-table">
              <thead>
                <tr>
                  <th scope="col">Area</th>
                  <th scope="col">What lives there</th>
                  <th scope="col">Where to find it</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">Chats &amp; Composer</th>
                  <td data-label="What lives there">
                    Just-type <strong>New conversation</strong> canvas and active chat stream. Pick
                    your <strong>Computer</strong>, <strong>Model</strong>, <strong>Mode</strong>{' '}
                    (Standard, Plan, Computer use), attachments, working folder, and saved
                    assistants directly in the composer bottom bar.
                  </td>
                  <td data-label="Where to find it">
                    Left sidebar → <strong>New conversation</strong> (plus <strong>Temp</strong> for
                    temporary chats) and recent conversations list
                  </td>
                </tr>
                <tr>
                  <th scope="row">Workspace Panel</th>
                  <td data-label="What lives there">
                    Collapsible right-side split pane with <strong>Overview</strong> (context meter,
                    folder, project, MCPs, skills), <strong>Terminal</strong>, <strong>Files</strong>,{' '}
                    <strong>Diff</strong>, <strong>Browser</strong>, <strong>Desktop</strong>, and{' '}
                    <strong>Artifacts</strong> — closed by default until you need it.
                  </td>
                  <td data-label="Where to find it">
                    Top-right panel icon in the chat header (expandable to full width)
                  </td>
                </tr>
                <tr>
                  <th scope="row">Devices</th>
                  <td data-label="What lives there">
                    Registered machines running Open Terminal (hub or remote hosts), plus pairing
                    wizard, health checks, and device sharing.
                  </td>
                  <td data-label="Where to find it">Left sidebar → <strong>Devices</strong></td>
                </tr>
                <tr>
                  <th scope="row">Workspaces</th>
                  <td data-label="What lives there">
                    Links to the apps beside Overseeker: managed OpenChamber instances and external
                    URLs. They keep their own login and are not proxied by Overseeker.
                  </td>
                  <td data-label="Where to find it">
                    Left sidebar → <strong>More → Workspaces</strong>
                  </td>
                </tr>
                <tr>
                  <th scope="row">Usage &amp; quotas</th>
                  <td data-label="What lives there">
                    Token/timing summary, 7d/30d/90d breakdowns, and the org monthly{' '}
                    <Hint text="A workspace-wide cap on total tokens per month. Owners and admins can set or clear it; an empty limit means no cap.">
                      token quota
                    </Hint>
                    .
                  </td>
                  <td data-label="Where to find it">
                    Left sidebar → <strong>More → Usage &amp; quotas</strong>
                  </td>
                </tr>
                <tr>
                  <th scope="row">Audit log</th>
                  <td data-label="What lives there">
                    Owner/admin event log plus a CSV download of the same org-scoped log (the
                    export caps at 10 000 rows).
                  </td>
                  <td data-label="Where to find it">
                    Sidebar footer → <strong>Settings → Workspace → Audit log</strong>
                  </td>
                </tr>
                <tr>
                  <th scope="row">Settings &amp; Account</th>
                  <td data-label="What lives there">
                    <strong>Settings</strong> (owners/admins) manages People, Providers &amp; models,
                    Skills &amp; plugins, Governance, SSO/SCIM, and Instance settings.{' '}
                    <strong>Account</strong> manages your password, 2FA, custom instructions,
                    memory, and personal MCP credentials.
                  </td>
                  <td data-label="Where to find it">
                    Sidebar footer → <strong>Settings</strong>, <strong>Appearance</strong>,{' '}
                    <strong>Help &amp; legal (?)</strong>, and your profile row
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        {/* ------------------------------------------------------- remote ---- */}
        <section className="help-section" id="help-remote" aria-labelledby="help-remote-title">
          <h3 className="help-section-title" id="help-remote-title">
            Remote-computer quickstart
          </h3>
          <p className="help-section-intro">
            The commands below clone the repository with <code>git</code> and run the node installer
            — or use an existing local clone with <code>--source &quot;$PWD&quot;</code>{' '}
            (<code>-Source (Get-Location)</code> on Windows).
            The target machine and the hub must reach each other over your{' '}
            <Hint text="A user-managed Tailscale tailnet: Overseeker does not create tunnels, ACLs or TLS. Install Tailscale and sign in to the same tailnet on both machines.">
              tailnet
            </Hint>
            .
          </p>

          <div className="help-platform">
            <h4 className="help-platform-title">macOS / Linux</h4>
            <CommandBlock
              label="1 · Install Open Terminal (node mode)"
              command={
                'git clone --depth 1 https://github.com/hzumbru1/overseeker.git ~/.overseeker/src \\\n  && bash ~/.overseeker/src/scripts/install/install.sh --mode node'
              }
              hint={
                <>
                  Node mode auto-binds Open Terminal to the machine's Tailscale IPv4 and prints the
                  Base URL and token. If it warns that Tailscale was not found it stays on{' '}
                  <code>127.0.0.1</code>; re-run with{' '}
                  <code>--terminal-bind &quot;$(tailscale ip -4)&quot;</code>. You can also use an
                  existing local clone with <code>--source &quot;$PWD&quot;</code>.
                </>
              }
            />
            <CommandBlock
              label="2 · Read the token"
              command={'grep OPEN_TERMINAL_API_KEY ~/.overseeker/etc/open-terminal.env'}
              hint={
                <>
                  The token file is mode <code>600</code>. After rotating the key, restart Open
                  Terminal, then use Devices → Edit on the existing row, paste the new token and Save.
                </>
              }
            />
            <CommandBlock
              label="3 · Check it answers"
              command={'curl -H "Authorization: Bearer <token>" http://<tailscale-ip>:18080/health'}
              hint={
                <>
                  Run this from the hub. A 200 means the Base URL is reachable; anything else is a
                  tailnet, bind address or token problem.
                </>
              }
            />
          </div>

          <div className="help-platform">
            <h4 className="help-platform-title">Windows (PowerShell)</h4>
            <CommandBlock
              label="1 · Install Open Terminal (node mode)"
              command={
                'git clone --depth 1 https://github.com/hzumbru1/overseeker.git "$env:USERPROFILE\\.overseeker\\src"; `\n  powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\\.overseeker\\src\\scripts\\install\\install.ps1" -Mode node'
              }
              hint="Needs Git; the installer uses per-user Scheduled Tasks, so no administrator rights. Node mode auto-detects the Tailscale IPv4 and binds Open Terminal to it (it falls back to 127.0.0.1 with a warning only when Tailscale is missing) and prints the Base URL and token."
            />
            <CommandBlock
              label="2 · Read the token"
              command={'Get-Content $env:USERPROFILE\\.overseeker\\open-terminal.key'}
              hint="The key file is ACL-restricted to the current user. After rotating it, restart Open Terminal, then use Devices → Edit on that row, paste the new token and Save."
            />
            <CommandBlock
              label="3 · Allow port 18080 (Windows Firewall)"
              command={
                'New-NetFirewallRule -DisplayName "Overseeker Open Terminal" -Direction Inbound `\n  -Protocol TCP -LocalPort 18080 -Action Allow -Profile Private'
              }
              hint={
                <>
                  Node mode binds the machine's Tailscale IPv4, so the port must be reachable from
                  the hub: run this in an elevated PowerShell to allow inbound TCP 18080 on the{' '}
                  <em>Private</em> profile (or accept the firewall prompt Windows raises on first
                  start). Never expose it to the open internet.
                </>
              }
            />
          </div>

          <h4 className="help-subtitle">Register it in Devices</h4>
          <p className="help-section-intro">
            An owner or admin can use the same form for the hub's own Open Terminal: kind{' '}
            <code>open-terminal</code>, Base URL <code>http://127.0.0.1:18080</code>, token from{' '}
            <code>~/.overseeker/etc/open-terminal.env</code> (macOS/Linux) or{' '}
            <code>%USERPROFILE%\.overseeker\open-terminal.key</code> (Windows). The hub install runs
            that service but does not add it to Devices for you, and <code>node</code> mode must not
            be installed on the hub again. Use this Open Terminal connection rather than the legacy{' '}
            <code>local</code> shell.
          </p>
          <ol className="help-ordered">
            <li>Devices → fill in a name, e.g. “Windows desktop”.</li>
            <li>
              Kind: <code>open-terminal</code>.
            </li>
            <li>
              Base URL: the address the installer printed, e.g.{' '}
              <code>http://&lt;tailscale-ip&gt;:18080</code>. The panes enable once it is stored.
            </li>
            <li>
              Token: the value from step 2 above. It is write-only and authenticates the hub to Open
              Terminal; owners/admins can use Devices → Edit to replace the token.
            </li>
            <li>Save, then open Terminal / Files / Browser / Desktop on that device.</li>
          </ol>

          <div className="help-notes">
            <p>
              <strong>Legacy local shell.</strong> A <code>local</code> device's direct terminal runs
              as the hub's OS account, so it is disabled by default. A server administrator may set{' '}
              <code>OVERSEEKER_ALLOW_LOCAL_TERMINAL=1</code> only on a trusted single-user hub; do
              not enable it for a multi-user deployment. Registering the hub's Open Terminal at{' '}
              <code>http://127.0.0.1:18080</code> is the normal path.
            </p>
            <p>
              <strong>HTTPS hints.</strong> Prefer HTTPS for anything off the local machine:
              <code>tailscale serve --bg 18080</code> in front of Open Terminal and{' '}
              <code>tailscale serve --bg 8787</code> in front of the hub, with{' '}
              <code>PUBLIC_URL</code> set to the resulting HTTPS origin. A user-managed
              Cloudflare Tunnel in front of the hub works the same way: <code>PUBLIC_URL</code>{' '}
              is the tunnel&apos;s HTTPS origin and <code>TRUST_PROXY=loopback</code> trusts
              its forwarded headers (see <code>docs/cloudflare-tunnel.md</code>).
            </p>
            <p>
              <strong>Firewall hints.</strong> On Linux keep port 18080 on the tailnet interface
              only, e.g.{' '}
              <code>sudo ufw allow in on tailscale0 to any port 18080 proto tcp</code> (adapt to
              your firewall). On Windows the node installer binds the Tailscale IPv4, so allow
              inbound TCP 18080 on the Private profile (step 3 above). Never expose the
              token-bearing port to the open internet.
            </p>
          </div>
        </section>

        {/* --------------------------------------------------- workspaces ---- */}
        <section className="help-section" id="help-workspaces" aria-labelledby="help-workspaces-title">
          <h3 className="help-section-title" id="help-workspaces-title">
            Workspaces, SSO and model providers
          </h3>
          <div className="help-notes">
            <p>
              <strong>Managed vs external workspace.</strong>{' '}
              <Hint text="Owners and admins create it from Workspaces → Provision OpenChamber on the hub's own Docker. Overseeker seals the UI password so Open signs in with single sign-on; the password is shown only once.">
                Provisioned OpenChamber
              </Hint>{' '}
              opens with one click and no password prompt, and gets Start / Stop / Restart /
              Deprovision. An external add-by-URL link stays a plain new-tab link that keeps its own
              login.
            </p>
            <p>
              <strong>SSO.</strong> Owners and admins open Settings; its Instance tab is offered only
              to the deployment's instance admin. Configure the OIDC issuer, client ID and client
              secret there. Failed hand-offs are not silent: the login page explains{' '}
              <code>?sso_error=&lt;code&gt;</code> codes and the Workspaces pane explains{' '}
              <code>?open_error=&lt;code&gt;</code> after a failed single sign-on into a managed
              instance.
            </p>
            <p>
              <strong>Providers.</strong> Cloud provider API keys and local OpenAI-compatible model
              servers (<strong>Unsloth Studio</strong>, Ollama, LM Studio, vLLM) live under{' '}
              <strong>Settings → Providers &amp; models</strong>, with sealed storage under{' '}
              <code>INSTANCE_SECRET_KEY</code>, live Probe/Scan discovery, and optional delivery to
              paired Open Terminal devices. External OpenChamber workspaces continue to manage their
              own provider configuration independently.
            </p>
            <p>
              <strong>Docs.</strong>{' '}
              <a
                className="help-doc-link"
                href={ADD_COMPUTERS_DOC_URL}
                target="_blank"
                rel="noreferrer"
                title="Full guide in the hzumbru1/overseeker repository"
              >
                docs/add-computers.md
              </a>{' '}
              covers the installers, the hub's own Open Terminal, updates and the device/workspace
              split in more detail.
            </p>
          </div>
        </section>

        {/* -------------------------------------------------- troubleshooting -- */}
        <section className="help-section" id="help-trouble" aria-labelledby="help-trouble-title">
          <h3 className="help-section-title" id="help-trouble-title">
            Troubleshooting
          </h3>

          <div className="help-trouble">
            <h4 className="help-subtitle">A device shows offline or its panes stay disabled</h4>
            <ul className="help-bullets">
              <li>
                Terminal, Files, Browser and Desktop only enable for a{' '}
                <Hint text="A device saved with kind open-terminal and a stored Base URL. The token authenticates the hub's requests to Open Terminal. Unconfigured remotes have no panes. A legacy local device has no Terminal pane unless the trusted-single-user OVERSEEKER_ALLOW_LOCAL_TERMINAL=1 opt-in is set; prefer the hub's Open Terminal at http://127.0.0.1:18080.">
                  configured open-terminal device
                </Hint>
                ; a missing Base URL keeps them greyed out, and a wrong or missing token makes their
                requests fail.
              </li>
              <li>
                From the device itself, check{' '}
                <code>curl http://127.0.0.1:18080/health</code> and <code>tailscale status</code>.
                From anywhere else, check the bound address and that the tailnet route works.
              </li>
              <li>
                A 401/502 means the stored token is not the current key: read it again (see the
                quickstart), restart Open Terminal, then use Devices → Edit on the existing row, paste the new token and Save.
              </li>
              <li>
                Service logs: <code>~/.overseeker/logs/open-terminal.log</code> on macOS/Linux,{' '}
                <code>%USERPROFILE%\.overseeker\logs\terminal.log</code> on Windows. Restart the
                per-user unit/task (launchd <code>dev.overseeker.open-terminal</code>, systemd{' '}
                <code>--user overseeker-open-terminal.service</code>, Windows Scheduled Task{' '}
                <em>Overseeker Open Terminal</em>).
              </li>
            </ul>

            <h4 className="help-subtitle">A workspace will not open</h4>
            <ul className="help-bullets">
              <li>
                A red banner in the Workspaces pane explains the <code>?open_error=</code> code when
                the single sign-on hand-off fails — read it there first.
              </li>
              <li>
                Managed OpenChamber: check the card's status badge, then Start or Restart it. If the
                container is missing, Deprovision and provision again — the UI password changes.
              </li>
              <li>
                External link: Overseeker does not proxy it, so <em>your browser</em> must reach it.
                Check the stored URL and the app's own login.
              </li>
              <li>
                SSO failures (<code>?sso_error=</code> on the login page): verify the redirect URI
                is registered exactly, that the issuer is reachable from the server, and that the
                IdP releases a verified email.
              </li>
            </ul>

            <h4 className="help-subtitle">Update and restart</h4>
            <ul className="help-bullets">
              <li>
                Remote computer or hub: re-run <strong>only the installer</strong> — the trailing
                command from the quickstart, not the <code>git clone</code> prefix (with a local
                clone, re-run the install script with <code>--source &quot;$PWD&quot;</code> /{' '}
                <code>-Source (Get-Location)</code>). It fast-forwards the checkout, rebuilds and
                restarts its services, keeping the token and data.
              </li>
              <li>
                Managed OpenChamber: Settings → Instance →{' '}
                <strong>Update OpenChamber image and recreate managed workspaces</strong> (instance
                admin).
              </li>
              <li>
                Stale UI after an update: reload the page. The app is a PWA served by the API, so a
                hard reload also picks up a new service worker.
              </li>
              <li>
                Keep the hub's <code>DATABASE_URL</code> on{' '}
                <code>pglite://&lt;prefix&gt;/data</code> (or a Postgres URL) in{' '}
                <code>hub.env</code>: the in-memory default loses everything on restart.
              </li>
            </ul>
          </div>
        </section>
      </div>
    </section>
  )
}

/* ------------------------------------------------------------------------- */
/* Checklist persistence                                                     */
/* ------------------------------------------------------------------------- */

const CHECKLIST_IDS = [
  'addComputer',
  'registerDevice',
  'workspace',
  'members',
  'sso',
  'providers',
  'review',
] as const

function readChecklist(): ChecklistState {
  if (typeof window === 'undefined') return {}
  try {
    const raw = window.localStorage.getItem(CHECKLIST_STORAGE_KEY)
    if (raw === null) return {}
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return {}
    const state: ChecklistState = {}
    for (const [id, value] of Object.entries(parsed)) {
      if (typeof value === 'boolean') state[id] = value
    }
    return state
  } catch {
    // Private mode / disabled storage: the checklist simply starts empty.
    return {}
  }
}

function writeChecklist(state: ChecklistState): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(CHECKLIST_STORAGE_KEY, JSON.stringify(state))
  } catch {
    /* ticks are a convenience; failing to persist them is not an error */
  }
}

/* ------------------------------------------------------------------------- */
/* Small pieces                                                              */
/* ------------------------------------------------------------------------- */

/** Scroll the help body to one section (chips at the top of the pane). */
function jumpToSection(id: string): void {
  const target = document.getElementById(id)
  if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

interface CommandBlockProps {
  label: string
  /** Command text, copied verbatim (including line breaks). */
  command: string
  hint?: ReactNode
}

/** Copyable command block with its own copied/failed feedback. */
function CommandBlock({ label, command, hint }: CommandBlockProps) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')

  async function handleCopy() {
    try {
      await copyText(command)
      setCopyState('copied')
    } catch {
      setCopyState('failed')
    }
    window.setTimeout(() => setCopyState('idle'), 2200)
  }

  return (
    <div className="help-cmd">
      <div className="help-cmd-head">
        <span className="help-cmd-label">{label}</span>
        <button
          type="button"
          className="ghost small help-copy"
          title={`Copy “${label}” to the clipboard`}
          onClick={() => void handleCopy()}
        >
          {copyState === 'copied' ? 'Copied' : copyState === 'failed' ? 'Copy failed' : 'Copy'}
        </button>
      </div>
      <pre className="help-cmd-code">
        <code>{command}</code>
      </pre>
      {hint ? <p className="help-cmd-hint">{hint}</p> : null}
      <span className="sr-only" role="status" aria-live="polite">
        {copyState === 'copied' ? `${label} copied to the clipboard` : ''}
        {copyState === 'failed' ? 'Copy failed — select the text and copy it manually' : ''}
      </span>
    </div>
  )
}

/**
 * Copy text to the clipboard, falling back to a temporary textarea when the
 * Clipboard API is unavailable (plain-HTTP contexts have no `navigator.clipboard`).
 */
async function copyText(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }
  if (typeof document === 'undefined') throw new Error('clipboard unavailable')
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.top = '-1000px'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  const copied = typeof document.execCommand === 'function' && document.execCommand('copy')
  document.body.removeChild(textarea)
  if (!copied) throw new Error('clipboard unavailable')
}
