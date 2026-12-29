import { useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import type { Conversation, Device, McpServer, OrgSkill } from '@morehelm/shared'
import { listMcpServers, listOrgSkills } from '../api.js'
import { applyTheme, readStoredAccent } from '../theme/themeEngine.js'
import { Dialog, Input, Tag } from '../ui/index.js'
import type { SettingsTab } from './Settings.js'

export interface CommandPaletteProps {
  open: boolean
  onClose: () => void
  conversations: Conversation[]
  devices: Device[]
  canViewAudit: boolean
  canViewInstance?: boolean
  workspacesEnabled?: boolean
  onOpenConversation: (conversationId: string) => void
  onSelectDevice: (deviceId: string) => void
  onOpenPane: (
    pane:
      | 'devices'
      | 'usage'
      | 'search'
      | 'library'
      | 'scheduled'
      | 'workspaces'
      | 'research'
      | 'activity'
      | 'help',
  ) => void
  onOpenSettings: (tab?: SettingsTab) => void
  onNewConversation?: () => void
  onToggleSidebar?: () => void
  onToggleWorkspacePanel?: () => void
  onOpenShortcuts?: () => void
}

interface PaletteItem {
  id: string
  group: 'Actions' | 'Appearance' | 'Conversations' | 'Devices' | 'Skills' | 'MCP servers'
  label: string
  hint?: string
  keywords: string
  run: () => void
}

/**
 * Keyboard-first Command Palette.
 * Opens with Cmd+K / Ctrl+K anywhere in the signed-in app.
 *
 * Security: only ever shows conversations and devices already held for the
 * signed-in user, plus lazily loaded org skills and MCP servers from the
 * existing permission-gated endpoints.
 */
export function CommandPalette({
  open,
  onClose,
  conversations,
  devices,
  canViewAudit,
  canViewInstance = false,
  workspacesEnabled = false,
  onOpenConversation,
  onSelectDevice,
  onOpenPane,
  onOpenSettings,
  onNewConversation,
  onToggleSidebar,
  onToggleWorkspacePanel,
  onOpenShortcuts,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const [skills, setSkills] = useState<OrgSkill[]>([])
  const [mcpServers, setMcpServers] = useState<McpServer[]>([])
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!open) return
    setQuery('')
    setActiveIndex(0)
    const frame = requestAnimationFrame(() => inputRef.current?.focus())

    let cancelled = false
    void listOrgSkills()
      .then((rows) => {
        if (!cancelled) setSkills(rows.filter((s) => s.enabled))
      })
      .catch(() => {
        if (!cancelled) setSkills([])
      })
    void listMcpServers()
      .then((rows) => {
        if (!cancelled) setMcpServers(rows)
      })
      .catch(() => {
        if (!cancelled) setMcpServers([])
      })
    return () => {
      cancelled = true
      cancelAnimationFrame(frame)
    }
  }, [open])

  const allItems = useMemo<PaletteItem[]>(() => {
    const items: PaletteItem[] = []

    if (onNewConversation) {
      items.push({
        id: 'action:new-chat',
        group: 'Actions',
        label: 'New conversation',
        hint: '⌘⇧N / Ctrl+Shift+N',
        keywords: 'new chat conversation create start shortcut',
        run: () => {
          onNewConversation()
          onClose()
        },
      })
    }

    if (onToggleSidebar) {
      items.push({
        id: 'action:toggle-sidebar',
        group: 'Actions',
        label: 'Toggle sidebar',
        hint: '⌘B / Ctrl+B',
        keywords: 'sidebar collapse expand hide show navigation shortcut',
        run: () => {
          onToggleSidebar()
          onClose()
        },
      })
    }

    if (onToggleWorkspacePanel) {
      items.push({
        id: 'action:toggle-workspace',
        group: 'Actions',
        label: 'Toggle workspace panel',
        hint: '⌘. / Ctrl+.',
        keywords: 'workspace panel changes diff terminal files artifacts overview shortcut',
        run: () => {
          onToggleWorkspacePanel()
          onClose()
        },
      })
    }

    items.push({
      id: 'action:settings',
      group: 'Actions',
      label: 'Open Settings',
      hint: '⌘, / Ctrl+,',
      keywords: 'settings preferences configuration shortcut',
      run: () => {
        onOpenSettings()
        onClose()
      },
    })

    items.push(
      {
        id: 'action:devices',
        group: 'Actions',
        label: 'Open Devices',
        keywords: 'devices computers nodes pair open terminal',
        run: () => {
          onOpenPane('devices')
          onClose()
        },
      },
      {
        id: 'action:usage',
        group: 'Actions',
        label: 'Open Usage & quotas',
        keywords: 'usage tokens quota breakdown limits',
        run: () => {
          onOpenPane('usage')
          onClose()
        },
      },
      {
        id: 'action:search',
        group: 'Actions',
        label: 'Search conversations',
        keywords: 'search find messages',
        run: () => {
          onOpenPane('search')
          onClose()
        },
      },
      {
        id: 'action:library',
        group: 'Actions',
        label: 'Open Artifacts library',
        keywords: 'artifacts files library',
        run: () => {
          onOpenPane('library')
          onClose()
        },
      },
      ...(workspacesEnabled
        ? [
            {
              id: 'action:workspaces',
              group: 'Actions' as const,
              label: 'Open Linked apps',
              keywords: 'linked apps workspaces openchamber open terminal',
              run: () => {
                onOpenPane('workspaces')
                onClose()
              },
            },
          ]
        : []),
      {
        id: 'action:scheduled',
        group: 'Actions',
        label: 'Open Scheduled tasks',
        keywords: 'scheduled tasks cron automation',
        run: () => {
          onOpenPane('scheduled')
          onClose()
        },
      },
      {
        id: 'action:research',
        group: 'Actions',
        label: 'Open Research',
        keywords: 'research panel web',
        run: () => {
          onOpenPane('research')
          onClose()
        },
      },
      {
        id: 'action:activity',
        group: 'Actions',
        label: 'Open Mission Control',
        keywords: 'activity feed events',
        run: () => {
          onOpenPane('activity')
          onClose()
        },
      },
      {
        id: 'action:account',
        group: 'Actions',
        label: 'Settings → Account',
        keywords: 'account profile password 2fa totp appearance instructions memory settings',
        run: () => {
          onOpenSettings('account')
          onClose()
        },
      },
      {
        id: 'action:help',
        group: 'Actions',
        label: 'Open Setup & help',
        keywords: 'help docs guides advisor',
        run: () => {
          onOpenPane('help')
          onClose()
        },
      },
      ...(onOpenShortcuts
        ? [
            {
              id: 'action:shortcuts',
              group: 'Actions' as const,
              label: 'Keyboard shortcuts',
              hint: '?',
              keywords: 'keyboard shortcuts hotkeys keys cheat sheet help',
              run: () => {
                onClose()
                onOpenShortcuts()
              },
            },
          ]
        : []),
      {
        id: 'appearance:dark',
        group: 'Appearance',
        label: 'Switch surface mode to Dark',
        hint: 'Gray 100',
        keywords: 'theme appearance surface mode dark gray default',
        run: () => {
          applyTheme('dark', readStoredAccent())
          onClose()
        },
      },
      {
        id: 'appearance:oled',
        group: 'Appearance',
        label: 'Switch surface mode to OLED',
        hint: 'True black',
        keywords: 'theme appearance surface mode oled black dark',
        run: () => {
          applyTheme('oled', readStoredAccent())
          onClose()
        },
      },
      {
        id: 'appearance:light',
        group: 'Appearance',
        label: 'Switch surface mode to Light',
        hint: 'White',
        keywords: 'theme appearance surface mode light white day',
        run: () => {
          applyTheme('light', readStoredAccent())
          onClose()
        },
      },
    )

    const settingsItem = (tab: SettingsTab, label: string, keywords: string): PaletteItem => ({
      id: `settings:${tab}`,
      group: 'Actions',
      label: `Settings → ${label}`,
      keywords: `settings ${keywords}`,
      run: () => {
        onOpenSettings(tab)
        onClose()
      },
    })
    items.push(settingsItem('tools', 'Apps & tools', 'apps mcp servers skills plugins extensions connectors'))
    if (canViewAudit) {
      items.push(
        settingsItem('members', 'People', 'members users invites roles'),
        settingsItem('workspace', 'Workspace', 'workspace sso scim audit quota governance'),
        settingsItem('providers', 'Providers & models', 'providers models ollama lmstudio unsloth keys'),
      )
    }
    if (canViewInstance) {
      items.push(settingsItem('instance', 'Instance', 'instance runtime docker system backup'))
    }

    for (const conv of conversations) {
      items.push({
        id: `conv:${conv.id}`,
        group: 'Conversations',
        label: conv.title || 'Untitled conversation',
        hint: conv.model ?? conv.harness,
        keywords: `${conv.title ?? ''} ${conv.model ?? ''} ${conv.harness}`,
        run: () => {
          onOpenConversation(conv.id)
          onClose()
        },
      })
    }

    for (const device of devices) {
      items.push({
        id: `device:${device.id}`,
        group: 'Devices',
        label: device.name,
        hint: device.kind,
        keywords: `${device.name} ${device.kind}`,
        run: () => {
          onSelectDevice(device.id)
          onClose()
        },
      })
    }

    for (const skill of skills) {
      items.push({
        id: `skill:${skill.slug}`,
        group: 'Skills',
        label: `@${skill.slug}`,
        hint: skill.name,
        keywords: `${skill.slug} ${skill.name} ${skill.description ?? ''}`,
        run: () => {
          onOpenSettings('tools')
          onClose()
        },
      })
    }

    for (const server of mcpServers) {
      items.push({
        id: `mcp:${server.name}`,
        group: 'MCP servers',
        label: server.name,
        hint: server.type,
        keywords: `${server.name} ${server.type} mcp`,
        run: () => {
          onOpenSettings('tools')
          onClose()
        },
      })
    }

    return items
  }, [
    canViewAudit,
    canViewInstance,
    conversations,
    devices,
    mcpServers,
    onClose,
    onNewConversation,
    onOpenConversation,
    onOpenPane,
    onOpenSettings,
    onOpenShortcuts,
    onSelectDevice,
    onToggleSidebar,
    onToggleWorkspacePanel,
    skills,
    workspacesEnabled,
  ])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return allItems.slice(0, 40)
    const terms = q.split(/\s+/).filter(Boolean)
    return allItems
      .filter((item) => {
        const hay = `${item.label} ${item.hint ?? ''} ${item.keywords} ${item.group}`.toLowerCase()
        return terms.every((term) => hay.includes(term))
      })
      .slice(0, 40)
  }, [allItems, query])

  const clampedIndex = filtered.length === 0 ? 0 : Math.min(activeIndex, filtered.length - 1)

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (filtered.length === 0) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex((cur) => (cur + 1) % filtered.length)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex((cur) => (cur - 1 + filtered.length) % filtered.length)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      filtered[clampedIndex]?.run()
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose()
      }}
      title="Command palette"
      ariaLabel="Command palette"
      size="md"
      className="palette-dialog"
      footer={
        <div className="palette-footer">
          <span>↑↓ navigate · Enter open · Esc close</span>
          <span className="palette-shortcut">⌘K / Ctrl+K</span>
        </div>
      }
    >
      <div className="palette-body">
        <Input
          ref={inputRef}
          type="search"
          aria-label="Search commands, conversations, devices, skills, and MCP servers"
          placeholder="Jump to a conversation, device, @skill, MCP server, theme, or setting…"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setActiveIndex(0)
          }}
          onKeyDown={handleKeyDown}
          autoComplete="off"
          spellCheck={false}
        />
        <div role="listbox" aria-label="Command palette results" className="palette-list">
          {filtered.length === 0 ? (
            <p className="muted small palette-empty">
              No matching commands, conversations, devices, or skills.
            </p>
          ) : (
            filtered.map((item, idx) => {
              const selected = idx === clampedIndex
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={selected ? 'palette-item active' : 'palette-item'}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={item.run}
                >
                  <span className="palette-item-main">
                    <span className="palette-item-label">{item.label}</span>
                    {item.hint ? <span className="palette-item-hint">{item.hint}</span> : null}
                  </span>
                  <Tag tone={selected ? 'accent' : 'neutral'}>{item.group}</Tag>
                </button>
              )
            })
          )}
        </div>
      </div>
    </Dialog>
  )
}
