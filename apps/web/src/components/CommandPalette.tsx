import { useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import type { Conversation, Device, McpServer, OrgSkill } from '@overseeker/shared'
import { listMcpServers, listOrgSkills } from '../api.js'
import { applyTheme, readStoredAccent } from '../theme/themeEngine.js'
import { Dialog, Input, Tag } from '../ui/index.js'
import type { SettingsTab } from './Settings.js'

export interface CommandPaletteProps {
  open: boolean
  onClose: () => void
  conversations: Conversation[]
  devices: Device[]
  canViewSettings: boolean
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
      | 'account'
      | 'help',
  ) => void
  onOpenSettings: (tab: SettingsTab) => void
  onNewConversation?: () => void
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
  canViewSettings,
  canViewAudit,
  canViewInstance = false,
  workspacesEnabled = false,
  onOpenConversation,
  onSelectDevice,
  onOpenPane,
  onOpenSettings,
  onNewConversation,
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
        keywords: 'new chat conversation create start',
        run: () => {
          onNewConversation()
          onClose()
        },
      })
    }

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
              label: 'Open Workspaces',
              keywords: 'workspaces openchamber open terminal',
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
        label: 'Open Account',
        keywords: 'account profile password 2fa totp appearance',
        run: () => {
          onOpenPane('account')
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

    if (canViewSettings) {
      if (canViewAudit) {
        items.push(
          {
            id: 'settings:members',
            group: 'Actions',
            label: 'Settings → People',
            keywords: 'settings members users invites roles',
            run: () => {
              onOpenSettings('members')
              onClose()
            },
          },
          {
            id: 'settings:workspace',
            group: 'Actions',
            label: 'Settings → Workspace',
            keywords: 'settings workspace sso scim audit quota governance',
            run: () => {
              onOpenSettings('workspace')
              onClose()
            },
          },
        )
      }
      items.push(
        {
          id: 'settings:providers',
          group: 'Actions',
          label: 'Settings → Providers & models',
          keywords: 'settings providers models ollama lmstudio unsloth mcp keys',
          run: () => {
            onOpenSettings('providers')
            onClose()
          },
        },
        {
          id: 'settings:skills',
          group: 'Actions',
          label: 'Settings → Skills & plugins',
          keywords: 'settings skills plugins bundles',
          run: () => {
            onOpenSettings('skills')
            onClose()
          },
        },
      )
      if (canViewInstance) {
        items.push({
          id: 'settings:instance',
          group: 'Actions',
          label: 'Settings → Instance',
          keywords: 'settings instance runtime docker system backup',
          run: () => {
            onOpenSettings('instance')
            onClose()
          },
        })
      }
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
          if (canViewSettings) onOpenSettings('skills')
          else void navigator.clipboard?.writeText(`@${skill.slug}`)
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
          if (canViewSettings) onOpenSettings('providers')
          onClose()
        },
      })
    }

    return items
  }, [
    canViewAudit,
    canViewInstance,
    canViewSettings,
    conversations,
    devices,
    mcpServers,
    onClose,
    onNewConversation,
    onOpenConversation,
    onOpenPane,
    onOpenSettings,
    onSelectDevice,
    skills,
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
