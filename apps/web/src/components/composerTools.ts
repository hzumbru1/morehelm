/** What the Tools button lists, shared by the chat box and the new chat box. */
import { useEffect, useState } from 'react'
import { findOAuthConnectorPreset, isNativeOAuthConnectorProvider, type McpServer, type OrgPlugin, type OrgSkill, type UserOrgSkillSettings } from '@morehelm/shared'
import {
  errorMessage,
  getActivepiecesStatus,
  getUserOrgSkillSettings,
  listOAuthConnectors,
  listOrgPlugins,
  listOrgSkills,
  updateUserOrgSkillSettings,
} from '../api.js'
import type { ComposerConnectorItem, ComposerSkills } from './ComposerControls.js'
import {
  defaultEnabledMcpNames,
  isHubHostedMcp,
  isMcpServerAttachable,
  mergeDefaultSelections,
} from '../composer-defaults.js'

export { defaultEnabledMcpNames, isHubHostedMcp, isMcpServerAttachable, mergeDefaultSelections }

export interface ConnectedHubConnector {
  key: string
  slug: string
  name: string
  description: string
}

/** The apps the signed-in person has connected, which a chat can switch on. */
export async function loadConnectedApps(): Promise<ConnectedHubConnector[]> {
  const [ap, oauth] = await Promise.all([
    getActivepiecesStatus().catch(() => null),
    listOAuthConnectors().catch(() => null),
  ])
  const list: ConnectedHubConnector[] = []
  if (ap?.orgConfig.enabled && ap.connection.configured) {
    list.push({
      key: 'activepieces',
      slug: 'activepieces',
      name: 'Activepieces',
      description: 'Connected app. Asks before it changes anything.',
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
        description: isNative && !app.mcpUrl && preset ? preset.builtInToolsSummary : 'Connected app',
      })
    }
  }
  return list
}

/** One row per MCP server this chat can use, or has on and can no longer use. */
export function mcpToolRows(
  servers: readonly McpServer[],
  enabled: readonly string[],
  { remoteDevice, opencode }: { remoteDevice: boolean; opencode: boolean },
): ComposerConnectorItem[] {
  const shown = servers.filter((srv) => srv.enabled || enabled.includes(srv.name))
  // Deleted while switched on: the run refuses by name, so it must be possible to switch off.
  const deleted = enabled.filter((name) => !servers.some((srv) => srv.name === name))
  return [
    ...shown.map((srv) => {
      const hubHosted = isHubHostedMcp(srv)
      const target = srv.type === 'local' ? (srv.command ?? []).join(' ') : (srv.url ?? '')
      return {
        id: `mcp:${srv.name}`,
        name: srv.displayName ?? srv.name,
        description: hubHosted
          ? 'Hub-hosted MCP · available on all devices'
          : remoteDevice
            ? opencode
              ? 'Managed on device (Settings → Apps & tools)'
              : 'This agent uses the servers set up in its own program on that computer'
            : `MCP server${target ? ` · ${target.length > 44 ? `${target.slice(0, 44)}…` : target}` : ''}`,
        enabled: enabled.includes(srv.name),
        disabled: hubHosted ? false : remoteDevice || !opencode,
        unavailableReason: hubHosted || remoteDevice ? undefined : srv.hubLocalUnavailableReason,
      }
    }),
    ...deleted.map((name) => ({
      id: `mcp:${name}`,
      name,
      description: 'Deleted. Switch it off to run.',
      enabled: true,
      disabled: !opencode,
    })),
  ]
}

/** The person's own choice of org skills and plugin rules; it applies to all their chats. */
export function useSkillChoices(orgId: string | undefined, running: boolean, onError: (message: string) => void) {
  const [orgSkills, setOrgSkills] = useState<OrgSkill[]>([])
  const [orgPlugins, setOrgPlugins] = useState<OrgPlugin[]>([])
  const [settings, setSettings] = useState<UserOrgSkillSettings | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let active = true
    void Promise.all([
      listOrgSkills().catch(() => [] as OrgSkill[]),
      // Plugin rules are half of what the opt-out controls, so an org
      // with rules and no skills still needs the switches (#47).
      listOrgPlugins().catch(() => [] as OrgPlugin[]),
      getUserOrgSkillSettings().catch(() => null),
    ]).then(([skills, plugins, loaded]) => {
      if (!active) return
      setOrgSkills(skills.filter((s) => s.enabled))
      setOrgPlugins(plugins.filter((pl) => pl.enabled && pl.rulesMarkdown.trim().length > 0))
      if (loaded) setSettings(loaded)
    })
    return () => {
      active = false
    }
  }, [orgId])

  async function save(patch: { enabled?: boolean; disabledSlugs?: string[] }) {
    if (busy || running || !settings) return
    const previous = settings
    setBusy(true)
    setSettings({ ...settings, ...patch })
    try {
      setSettings(await updateUserOrgSkillSettings(patch))
    } catch (err) {
      setSettings(previous)
      onError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const items = [
    ...orgSkills.map((skill) => ({ slug: skill.slug, label: skill.name, hint: skill.description || 'Skill' })),
    ...orgPlugins
      .filter((plugin) => !orgSkills.some((skill) => skill.slug === plugin.slug))
      .map((plugin) => ({ slug: plugin.slug, label: plugin.name, hint: plugin.description || 'Plugin rules' })),
  ]
  const skills: ComposerSkills | undefined =
    settings && items.length > 0
      ? {
          items: items.map((item) => ({ ...item, enabled: !settings.disabledSlugs.includes(item.slug) })),
          enabled: settings.enabled,
          busy,
          onToggleAll: () => void save({ enabled: !settings.enabled }),
          onToggle: (slug) => {
            const off = new Set(settings.disabledSlugs)
            if (off.has(slug)) off.delete(slug)
            else off.add(slug)
            void save({ disabledSlugs: [...off] })
          },
        }
      : undefined
  return { orgSkills, orgPlugins, skills }
}
