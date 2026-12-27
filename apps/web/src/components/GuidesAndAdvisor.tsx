import { useEffect, useMemo, useState } from 'react'
import type { OrgDiagnosticsReport } from '@morehelm/shared'
import { errorMessage, getOrgDiagnostics } from '../api.js'
import { Banner, ButtonGroup, EmptyState, Tag } from '../ui/index.js'

interface GuideEntry {
  id: string
  category: 'Setup' | 'Chat & Tools' | 'MCP & Skills' | 'Enterprise Security' | 'AI Troubleshooting'
  title: string
  summary: string
  whereInUi: string
  steps: string[]
  keywords: string[]
  docFile: string
}

const GUIDES: readonly GuideEntry[] = [
  {
    id: 'hexos-docker-deploy',
    category: 'Setup',
    title: 'Deploy on HexOS, TrueNAS SCALE, or Docker Compose',
    summary: 'Run MoreHelm on a NAS or server with persistent ZFS/Postgres storage and HTTPS.',
    whereInUi: 'Host / NAS Custom App YAML + npm run doctor',
    steps: [
      'Create persistent ZFS dataset(s) on your pool (/mnt/<pool>/apps/morehelm/data).',
      'Paste deploy/hexos/docker-compose.hexos-lite.yml (1-container PGlite) or docker-compose.hexos.yml (Postgres 16).',
      'Set INSTANCE_SECRET_KEY (openssl rand -hex 32) and an https:// PUBLIC_URL (HexOS Anywhere or Tailscale Serve).',
      'Run npm run doctor -- --url https://<your-hub> to confirm 0 errors.',
    ],
    keywords: ['hexos', 'truenas', 'docker', 'compose', 'install', 'zfs', 'pglite', 'postgres', 'https'],
    docFile: 'docs/guides/01-setup-and-deployment.md',
  },
  {
    id: 'connect-devices',
    category: 'Setup',
    title: 'Connect computers (Open Terminal pairing & local devices)',
    summary: 'Add remote macOS/Linux/Windows workstations or the hub host itself.',
    whereInUi: 'Sidebar → Devices → Add device',
    steps: [
      'Click Devices in the left sidebar, then Add device → Create pairing code for a one-line installer command.',
      'Or click Add manually instead to register an existing Open Terminal URL + token, or a local device.',
      'Pick your computer directly in the bottom bar of the chat composer to start chatting and unlock the right Workspace Panel.',
    ],
    keywords: ['device', 'open-terminal', 'pair', 'node', 'remote', 'mac', 'windows', 'linux', 'local'],
    docFile: 'docs/guides/01-setup-and-deployment.md',
  },
  {
    id: 'local-models-unsloth',
    category: 'Setup',
    title: 'Connect local models (Unsloth Studio, Ollama, LM Studio, vLLM)',
    summary: 'Discover and run local LLMs with live context-window detection and device-side tool execution.',
    whereInUi: 'Settings → Providers & models → Add models · Composer Model picker',
    steps: [
      'Start Unsloth Studio (default http://127.0.0.1:8888), Ollama, LM Studio, or vLLM on your host.',
      'Open Settings → Providers & models, click Add models and choose A model server on a computer.',
      'Click Scan for model servers and add yours, or enter its address and click Save. Then click Send to computer if it asks for it.',
      'Select any discovered model directly from the Model dropdown in the bottom bar of the chat composer.',
    ],
    keywords: ['unsloth', 'ollama', 'lm studio', 'vllm', 'local', 'model', 'gguf', 'provider', '8888'],
    docFile: 'docs/providers-models.md',
  },
  {
    id: 'chat-composer-ergonomics',
    category: 'Chat & Tools',
    title: 'Chat-First composer: computer/model picker, folder picker, paste/drop & dictation',
    summary: 'Start chatting from the centered prompt box, pick computers/models/folders inline, paste screenshots, or dictate.',
    whereInUi: 'Composer bottom bar (+, Computer, Model, Mode, Dictate) & top-right Workspace Panel',
    steps: [
      'Click New conversation and pick your Computer, Model, and Mode (Standard, Plan, or Computer use) in the bottom bar of the composer.',
      'Click + in the composer bar to attach files, capture a screenshot, pick a Working folder visually, or insert a saved assistant.',
      'Paste images directly (Cmd/Ctrl+V), drag-and-drop files onto the composer, or click the mic icon for local Whisper or browser dictation.',
      'Use Edit on any user turn or Regenerate on any assistant reply to rewind and retry.',
    ],
    keywords: ['folder', 'picker', 'browse', 'paste', 'drag', 'drop', 'dictate', 'voice', 'whisper', 'edit', 'regenerate', 'composer', 'mode'],
    docFile: 'docs/guides/02-chat-and-productivity.md',
  },
  {
    id: 'temporary-chat-and-export',
    category: 'Chat & Tools',
    title: 'Temporary chats, Markdown export & Right Workspace Panel (Terminal, Files, Diff)',
    summary: 'Run unsaved temporary chats, export Markdown transcripts, and open side-by-side Terminal, Files, and Diff/PR tools.',
    whereInUi: 'Sidebar (Temp) · Chat ⋯ menu (Export (.md)) · Top-right Workspace Panel toggle',
    steps: [
      'Click Temp next to New conversation (or toggle Temporary chat in the composer + menu) for an in-memory chat that is discarded on close.',
      'Open the ⋯ menu in the chat top bar (or a conversation row) and choose Export (.md) for a clean Markdown transcript.',
      'Click the Workspace Panel icon in the top-right header to open Overview, Terminal, Files, Diff, Browser, Desktop, or Artifacts side-by-side.',
    ],
    keywords: ['temporary', 'ephemeral', 'incognito', 'export', 'markdown', 'diff', 'pr', 'git', 'commit', 'workspace panel', 'terminal', 'files'],
    docFile: 'docs/guides/02-chat-and-productivity.md',
  },
  {
    id: 'research-and-artifacts',
    category: 'Chat & Tools',
    title: 'Research Mode, Interactive App Artifacts & Org Share Links',
    summary: 'Launch multi-source research reports and share sandboxed HTML apps with teammates.',
    whereInUi: 'Sidebar → More → Research · Sidebar → Artifacts · Workspace Panel → Artifacts',
    steps: [
      'Open Sidebar → More → Research to start quick/standard/deep investigations that produce a saved document report.',
      'Assistant ```app / ```interactive HTML fences render in a sandboxed iframe inside the right Workspace Panel → Artifacts tab.',
      'Open Sidebar → Artifacts to browse saved artifacts and click Publish org link for a signed-in-members-only link.',
    ],
    keywords: ['research', 'artifact', 'interactive', 'app', 'html', 'share', 'link', 'publish', 'slides', 'sheet'],
    docFile: 'docs/guides/02-chat-and-productivity.md',
  },
  {
    id: 'computer-use-screenshot',
    category: 'Chat & Tools',
    title: 'Desktop Computer Use & Screenshot-to-Chat (Cmd/Ctrl+Shift+S)',
    summary: 'Let agents see and interact with Open Terminal desktops, or capture your screen into chat.',
    whereInUi: 'Composer Mode (Computer use) & + menu (Capture screenshot) · Workspace Panel (Desktop)',
    steps: [
      'For an Open Terminal device, switch the composer Mode selector to Computer use to attach approval-gated desktop tools and open the Desktop tab in the right Workspace Panel.',
      'In the browser composer, click + → Capture screenshot to capture a window/screen into your next prompt.',
      'In the Tauri desktop app, press Cmd/Ctrl+Shift+S to capture a region straight into chat.',
    ],
    keywords: ['computer use', 'desktop', 'screenshot', 'capture', 'vnc', 'gui', 'hotkey', 'tauri'],
    docFile: 'docs/guides/02-chat-and-productivity.md',
  },
  {
    id: 'org-mcp-and-user-creds',
    category: 'MCP & Skills',
    title: 'Add MCP servers, and use them with your own key',
    summary: 'An owner or admin adds a server once. Everyone turns it on for their own computers.',
    whereInUi: 'Settings → Apps & tools → MCP servers · Chat + or ⋯ → MCP servers',
    steps: [
      'Owners and admins: open Settings → Apps & tools → MCP servers and choose Add MCP servers. Pick one, paste its config, or enter a command or address.',
      'If it says Needs your key, choose Your key and paste it. It is stored encrypted, and other members and admins cannot see it.',
      'Choose Turn on to use it on your computer. Under On your computers you can pick what each one has, then sync.',
      'Inside any chat, click + → MCP servers to choose which ones that chat can use.',
    ],
    keywords: ['mcp', 'credentials', 'sync', 'token', 'override', 'toggle', 'stdio', 'http', 'per-user'],
    docFile: 'docs/guides/03-mcps-skills-and-plugins.md',
  },
  {
    id: 'org-skills-plugins',
    category: 'MCP & Skills',
    title: 'Skills and plugins',
    summary: 'Skills are instructions your agents can follow. Plugins switch several tools and skills on together.',
    whereInUi: 'Settings → Apps & tools → Skills · Plugins',
    steps: [
      'Owners and admins: open Settings → Apps & tools → Skills or Plugins and paste a public GitHub link under Add from a link. You see everything in it before you choose Add.',
      'You can also choose New skill, or add SKILL.md files you already have. CI can add them through POST /api/org/skills/import-bundle.',
      'Anyone can choose Make one with AI to write a skill in a chat. An owner or admin then chooses Review and add.',
      'Type @ and the short name of a skill in a chat to use it.',
      'Under Plugins, group the MCP servers, skills and rules people use together.',
      'To put skills on a computer, sync it under Apps & tools → MCP servers → On your computers.',
    ],
    keywords: ['skill', 'skill.md', 'plugin', 'bundle', 'git', 'github', 'link', 'marketplace', 'ci', 'import', 'sync', 'drift'],
    docFile: 'docs/guides/03-mcps-skills-and-plugins.md',
  },
  {
    id: 'sso-scim-2fa',
    category: 'Enterprise Security',
    title: 'OIDC SSO, SCIM 2.0 provisioning & TOTP two-factor auth (2FA)',
    summary: 'Automate employee onboarding/offboarding with Okta/Entra/Google and protect password logins.',
    whereInUi: 'Settings → Instance (OIDC) · Workspace → SCIM 2.0 · Account → Two-factor authentication',
    steps: [
      'Configure OIDC issuer/client credentials in Settings → Instance (client secret is sealed with INSTANCE_SECRET_KEY).',
      'Open Settings → Workspace → SCIM 2.0, copy the SCIM Base URL, create a one-time bearer token, and paste both into Okta/Entra/Google.',
      'Map synced SCIM groups to Admin/Member roles; deactivating a user in your IdP revokes their active sessions immediately.',
      'For password accounts, enroll a 6-digit authenticator app in Account → Two-factor authentication and save your 8 recovery codes.',
    ],
    keywords: ['sso', 'oidc', 'scim', 'okta', 'entra', 'azure', 'google', 'totp', '2fa', 'mfa', 'recovery', 'deprovision'],
    docFile: 'docs/guides/04-enterprise-security-sso-scim-2fa.md',
  },
  {
    id: 'governance-siem',
    category: 'Enterprise Security',
    title: 'Org Governance Pack, Retention Pruning & SIEM Audit Webhooks',
    summary: 'Enforce mandatory org instructions, feature toggles, model allowlists, quotas & SIEM streaming.',
    whereInUi: 'Settings → Workspace → Governance & Audit log',
    steps: [
      'Open Settings → Workspace → Governance to set non-overridable mandatory org instructions (applied to standard & ephemeral chats).',
      'Toggle Computer Use, Ephemeral Chats, Org Artifact Links, or Require SSO Login.',
      'Set Allowed Models, Per-User Monthly Token Limits, and Conversation Retention Days (with on-demand pruning).',
      'Configure an HTTPS SIEM Webhook URL + HMAC-SHA256 signing secret to stream audit events in real time.',
    ],
    keywords: ['governance', 'policy', 'siem', 'webhook', 'hmac', 'retention', 'prune', 'quota', 'models', 'audit'],
    docFile: 'docs/guides/04-enterprise-security-sso-scim-2fa.md',
  },
  {
    id: 'internal-signing-legal',
    category: 'Enterprise Security',
    title: 'Zero-cost internal desktop signing & Apache-2.0 Legal Gate',
    summary: 'Let an AI agent sign macOS/Windows/Linux Tauri builds with your internal CA + MDM/GPO.',
    whereInUi: 'docs/AGENT-INTERNAL-SIGNING.md · Sidebar footer → Help & legal (?) → License & terms',
    steps: [
      'Point your AI coding agent at docs/AGENT-INTERNAL-SIGNING.md to generate free Tauri Ed25519 updater keys and sign with your internal PKI/CA.',
      'Distribute only your public Root CA via Jamf/Kandji/Intune/AD GPO and host signed updates via MOREHELM_UPDATES_DIR.',
      'Every user reviews and accepts Apache-2.0 TERMS.md & DISCLAIMER.md on first sign-in (recorded in legal_acceptances and audit log).',
    ],
    keywords: ['signing', 'codesign', 'signtool', 'mdm', 'gpo', 'intune', 'tauri', 'updater', 'license', 'terms', 'legal', 'liability'],
    docFile: 'docs/AGENT-INTERNAL-SIGNING.md',
  },
  {
    id: 'ai-environment-advisor',
    category: 'AI Troubleshooting',
    title: 'Use your own AI model to audit security & troubleshoot MoreHelm',
    summary: 'Export a secret-free diagnostic snapshot and let your AI model inspect and fix issues.',
    whereInUi: 'Sidebar footer → Help & legal (?) → Setup & help · CLI: npm run doctor -- --json',
    steps: [
      'Use the AI Environment & Security Advisor below to review live secret-free checks.',
      'Click Copy AI Audit Prompt to paste into Claude, Qwen, Gemini, ChatGPT, or an agent CLI—never paste raw keys or .env secrets.',
      'Or point an agent CLI at docs/AGENT-SETUP-SECURITY-TROUBLESHOOT.md and let it run `npm run doctor -- --json`.',
    ],
    keywords: ['ai', 'advisor', 'troubleshoot', 'security', 'doctor', 'audit', 'debug', 'diagnostics', 'environment', 'qwen', 'claude'],
    docFile: 'docs/guides/05-ai-environment-advisor-and-troubleshooting.md',
  },
]

const DOCS_REPO_BASE = 'https://github.com/hzumbru1/morehelm/blob/main/'

export function GuidesAndAdvisor({ canViewAdmin }: { canViewAdmin: boolean }) {
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState<string>('All')
  const [diag, setDiag] = useState<OrgDiagnosticsReport | null>(null)
  const [diagLoading, setDiagLoading] = useState(false)
  const [diagError, setDiagError] = useState('')
  const [copyError, setCopyError] = useState('')
  const [copiedPrompt, setCopiedPrompt] = useState(false)
  const [promptExpanded, setPromptExpanded] = useState(false)

  const categories = ['All', 'Setup', 'Chat & Tools', 'MCP & Skills', 'Enterprise Security', 'AI Troubleshooting']

  const filteredGuides = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return GUIDES.filter((g) => {
      if (category !== 'All' && g.category !== category) return false
      if (!needle) return true
      const hay = [g.title, g.summary, g.whereInUi, g.category, ...g.keywords, ...g.steps]
        .join(' ')
        .toLowerCase()
      return needle.split(/\s+/).every((part) => hay.includes(part))
    })
  }, [query, category])

  async function loadDiagnostics() {
    if (!canViewAdmin) return
    setDiagLoading(true)
    setDiagError('')
    setCopyError('')
    try {
      setDiag(await getOrgDiagnostics())
    } catch (err) {
      setDiagError(errorMessage(err))
    } finally {
      setDiagLoading(false)
    }
  }

  useEffect(() => {
    if (canViewAdmin) void loadDiagnostics()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canViewAdmin])

  async function handleCopyAiPrompt() {
    if (!diag) return
    setCopyError('')
    const text = diag.aiAdvisorPrompt
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text)
        setCopiedPrompt(true)
        setTimeout(() => setCopiedPrompt(false), 2500)
        return
      }
    } catch {
      // Fall through to execCommand fallback for plain-HTTP or restricted contexts.
    }
    try {
      const el = document.createElement('textarea')
      el.value = text
      el.setAttribute('readonly', '')
      el.style.position = 'fixed'
      el.style.opacity = '0'
      document.body.appendChild(el)
      el.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(el)
      if (ok) {
        setCopiedPrompt(true)
        setTimeout(() => setCopiedPrompt(false), 2500)
        return
      }
    } catch {
      // Fall through to manual copy prompt box.
    }
    setPromptExpanded(true)
    setCopyError('Could not copy automatically — select and copy the prompt below.')
  }

  return (
    <>
      <section className="help-section" id="help-guides" aria-labelledby="help-guides-title">
        <h3 className="help-section-title" id="help-guides-title">
          Searchable how-to guides
        </h3>
        <p className="muted small settings-zero-margin">
          Filter step-by-step instructions for every MoreHelm feature. Illustrated Markdown guides
          with full UI screenshots live in <code>docs/guides/</code>.
        </p>

        <div className="settings-inline-row">
          <input
            type="search"
            className="settings-grow"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search guides (e.g. HexOS, SCIM, TOTP, MCP, folder picker, signing, SIEM)…"
            aria-label="Search how-to guides"
          />
          {query ? (
            <button type="button" className="ghost small" onClick={() => setQuery('')}>
              Clear
            </button>
          ) : null}
        </div>

        <div className="help-toc">
          {categories.map((cat) => (
            <button
              key={cat}
              type="button"
              className={category === cat ? 'help-toc-chip active' : 'help-toc-chip'}
              aria-pressed={category === cat}
              onClick={() => setCategory(cat)}
            >
              {cat}
            </button>
          ))}
        </div>

        {filteredGuides.length === 0 ? (
          <EmptyState
            title={`No guides matched “${query}”`}
            description="Try a broader term like “SCIM”, “MCP”, or “Docker”, or reset the category filter."
            action={
              <button
                type="button"
                className="ghost small"
                onClick={() => {
                  setQuery('')
                  setCategory('All')
                }}
              >
                Reset filters
              </button>
            }
          />
        ) : (
          <div className="settings-stack-sm">
            {filteredGuides.map((g) => (
              <details key={g.id} className="guide-card">
                <summary className="guide-summary">
                  <div className="settings-item-title-row">
                    <strong>{g.title}</strong>
                    <Tag tone="neutral">{g.category}</Tag>
                  </div>
                  <span className="muted small">{g.summary}</span>
                </summary>
                <div className="guide-content">
                  <div className="small">
                    <strong>Where to find it:</strong> <span>{g.whereInUi}</span>
                  </div>
                  <ol className="small guide-steps">
                    {g.steps.map((step) => (
                      <li key={step}>{step}</li>
                    ))}
                  </ol>
                  <div>
                    <a
                      href={`${DOCS_REPO_BASE}${g.docFile}`}
                      target="_blank"
                      rel="noreferrer"
                      className="small"
                    >
                      Open illustrated Markdown guide ({g.docFile}) ↗
                    </a>
                  </div>
                </div>
              </details>
            ))}
          </div>
        )}
      </section>

      <section className="help-section" id="help-ai-advisor" aria-labelledby="help-ai-advisor-title">
        <div className="settings-inline-row-between">
          <h3 className="help-section-title" id="help-ai-advisor-title">
            AI Environment &amp; Security Advisor
          </h3>
          {canViewAdmin ? (
            <button
              type="button"
              className="ghost small"
              disabled={diagLoading}
              onClick={() => void loadDiagnostics()}
            >
              {diagLoading ? 'Scanning…' : 'Refresh diagnostics'}
            </button>
          ) : null}
        </div>
        <p className="muted small settings-zero-margin">
          Generate a <strong>100% secret-free</strong> environment &amp; security snapshot and hand
          it to your own AI model (Claude, Qwen, Gemini, ChatGPT, or a MoreHelm chat) to audit
          risks and guide configuration fixes.
        </p>

        {!canViewAdmin ? (
          <p className="muted small settings-zero-margin">
            Live workspace diagnostics are available to workspace owners and admins.
          </p>
        ) : diagError ? (
          <Banner tone="danger">{diagError}</Banner>
        ) : !diag ? (
          <p className="muted small settings-zero-margin">Loading live environment diagnostics…</p>
        ) : (
          <div className="settings-stack">
            <div className="advisor-summary-bar small">
              <span>v{diag.appVersion}</span>
              {diag.nodeVersion ? <span>· Node {diag.nodeVersion}</span> : null}
              <span>· Schema v{diag.schemaVersion}</span>
              {diag.databaseDriver ? <span>· DB: {diag.databaseDriver}</span> : null}
              <span>· Members: {diag.workspace.memberCount}</span>
              <span>· Devices: {diag.workspace.deviceCount}</span>
              <span>· MCPs: {diag.workspace.mcpServerCount}</span>
              <span>· Skills: {diag.workspace.orgSkillCount}</span>
            </div>

            <div className="settings-stack-sm">
              {diag.checks.map((c) => (
                <div key={c.id} className="advisor-check-card">
                  <div className="settings-item-title-row">
                    <Tag
                      tone={
                        c.severity === 'critical'
                          ? 'danger'
                          : c.severity === 'warn'
                            ? 'warn'
                            : 'ok'
                      }
                    >
                      {c.severity.toUpperCase()}
                    </Tag>
                    <strong className="small">{c.title}</strong>
                  </div>
                  <span className="muted small">{c.detail}</span>
                  {c.remediation ? (
                    <span className="small">
                      <strong>Fix:</strong> {c.remediation}
                    </span>
                  ) : null}
                </div>
              ))}
            </div>

            <ButtonGroup>
              <button type="button" className="primary" onClick={() => void handleCopyAiPrompt()}>
                {copiedPrompt ? 'Copied AI audit prompt!' : 'Copy secret-free AI audit prompt'}
              </button>
              <button
                type="button"
                className="ghost small"
                onClick={() => setPromptExpanded((open) => !open)}
              >
                {promptExpanded ? 'Hide prompt text' : 'View / select prompt text'}
              </button>
              <a
                href={`${DOCS_REPO_BASE}docs/AGENT-SETUP-SECURITY-TROUBLESHOOT.md`}
                target="_blank"
                rel="noreferrer"
                className="small"
              >
                Open AI Agent Setup &amp; Troubleshooting Playbook ↗
              </a>
            </ButtonGroup>
            {copyError ? <Banner tone="danger">{copyError}</Banner> : null}
            {promptExpanded ? (
              <textarea
                readOnly
                value={diag.aiAdvisorPrompt}
                aria-label="Secret-free AI audit prompt"
                rows={10}
                onFocus={(e) => e.currentTarget.select()}
                className="advisor-prompt-textarea"
              />
            ) : null}
          </div>
        )}
      </section>
    </>
  )
}
