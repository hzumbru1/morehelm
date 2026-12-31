import { useEffect, useState } from 'react'
import { Banner, Button, Icon, Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/index.js'
import {
  listMcpServers,
  listOrgPlugins,
  listOrgSkills,
  type OrgImportRequest,
} from '../api.js'
import type { ToolsSubTab } from '../settings-search.js'
import { ActivepiecesPanel } from './ActivepiecesPanel.js'
import { AddFromLink } from './AddFromLink.js'
import { McpDeviceSync } from './McpDeviceSync.js'
import { McpExtensionsGallery } from './McpExtensionsGallery.js'
import { OAuthConnectorsPanel } from './OAuthConnectorsPanel.js'
import { OrgImportDialog } from './OrgImportDialog.js'
import { OrgPlugins, OrgSkills } from './OrgSkillsPlugins.js'
import { UnifiedPluginInstaller } from './UnifiedPluginInstaller.js'
import { WebSearchPanel } from './WebSearchPanel.js'

export interface AppsToolsProps {
  currentUserId?: string
  /** Owners and admins add tools and choose who can use them. */
  canManage: boolean
  /** Bumped by the Settings refresh button. */
  refreshKey: number
  /** Controlled sub-tab requested by Settings search. */
  activeSubTab?: ToolsSubTab
  onSubTabChange?: (tab: ToolsSubTab) => void
  /** `.mcpb` file opened through MoreHelm Desktop. */
  stagedMcpbFile?: File | null
  onStagedMcpbConsumed?: () => void
  /** Open a new chat that helps write a skill. */
  onMakeSkill: () => void
}

interface ToolCounts {
  apps: number | null
  mcp: number | null
  skills: number | null
  plugins: number | null
}

/**
 * Settings → Apps & tools: the one place for everything an agent can use.
 * Every member sees it; adding and removing is for owners and admins.
 */
export function AppsTools({
  currentUserId,
  canManage,
  refreshKey,
  activeSubTab,
  onSubTabChange,
  stagedMcpbFile = null,
  onStagedMcpbConsumed,
  onMakeSkill,
}: AppsToolsProps) {
  const [tab, setTab] = useState<ToolsSubTab>(
    activeSubTab ?? (stagedMcpbFile ? 'mcp' : 'apps'),
  )
  useEffect(() => {
    if (activeSubTab !== undefined) setTab(activeSubTab)
  }, [activeSubTab])

  function selectTab(next: ToolsSubTab) {
    setTab(next)
    onSubTabChange?.(next)
  }

  // Turning a server on or off changes what each computer holds, and the other way round.
  const [changes, setChanges] = useState(0)
  const [importing, setImporting] = useState<OrgImportRequest | null>(null)
  const [installerOpen, setInstallerOpen] = useState(false)
  const [installerNotice, setInstallerNotice] = useState('')
  // A `.mcpb` file read from a release link gets the same review as one from disk.
  const [linkedMcpbFile, setLinkedMcpbFile] = useState<File | null>(null)
  const [counts, setCounts] = useState<ToolCounts>({
    apps: null,
    mcp: null,
    skills: null,
    plugins: null,
  })
  const key = `${refreshKey}:${changes}`
  const changed = () => setChanges((n) => n + 1)

  useEffect(() => {
    let cancelled = false
    const loadAppsCount = fetch('/api/oauth-connectors', {
      headers: { accept: 'application/json' },
      credentials: 'same-origin',
    })
      .then((res) => (res.ok ? (res.json() as Promise<{ apps?: unknown[] }>) : null))
      .then((data) => (Array.isArray(data?.apps) ? data.apps.length : null))
      .catch(() => null)
    const loadMcpCount = listMcpServers()
      .then((rows) => (canManage ? rows.length : rows.filter((r) => r.enabled).length))
      .catch(() => null)
    const loadSkillsCount = listOrgSkills()
      .then((rows) => rows.length)
      .catch(() => null)
    const loadPluginsCount = listOrgPlugins()
      .then((rows) => rows.length)
      .catch(() => null)

    void Promise.all([loadAppsCount, loadMcpCount, loadSkillsCount, loadPluginsCount]).then(
      ([apps, mcp, skills, plugins]) => {
        if (!cancelled) setCounts({ apps, mcp, skills, plugins })
      },
    )
    return () => {
      cancelled = true
    }
  }, [canManage, refreshKey, changes])

  const checkLink = (url: string) => setImporting({ url })

  return (
    <div className="settings-stack">
      {canManage ? (
        <div className="plugin-tools-topbar">
          <p className="plugin-tools-topbar-copy">
            Install any GitHub plugin, Remote MCP URL, Claude/Cursor/VS Code JSON snippet, or .mcpb
            bundle in one place.
          </p>
          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              setInstallerNotice('')
              setInstallerOpen(true)
            }}
          >
            <Icon name="plus" size={14} />
            <span>Add plugin or connector</span>
          </Button>
        </div>
      ) : null}

      {installerNotice ? (
        <Banner
          tone="ok"
          action={
            <Button variant="ghost" size="sm" onClick={() => setInstallerNotice('')}>
              Dismiss
            </Button>
          }
        >
          {installerNotice}
        </Banner>
      ) : null}

      <Tabs
        value={tab}
        onValueChange={(next) => selectTab(next as ToolsSubTab)}
        className="settings-subtabs"
      >
        <TabsList className="settings-subtabs-list" aria-label="Apps and tools">
          <TabsTrigger value="apps" onClick={() => selectTab('apps')}>
            <Icon name="grid" size={14} />
            <span>Apps</span>
            {counts.apps !== null ? <span className="settings-tab-count">{counts.apps}</span> : null}
          </TabsTrigger>
          <TabsTrigger value="mcp" onClick={() => selectTab('mcp')}>
            <Icon name="plug" size={14} />
            <span>MCP servers</span>
            {counts.mcp !== null ? <span className="settings-tab-count">{counts.mcp}</span> : null}
          </TabsTrigger>
          <TabsTrigger value="skills" onClick={() => selectTab('skills')}>
            <Icon name="sparkles" size={14} />
            <span>Skills</span>
            {counts.skills !== null ? (
              <span className="settings-tab-count">{counts.skills}</span>
            ) : null}
          </TabsTrigger>
          <TabsTrigger value="plugins" onClick={() => selectTab('plugins')}>
            <Icon name="package" size={14} />
            <span>Plugins</span>
            {counts.plugins !== null ? (
              <span className="settings-tab-count">{counts.plugins}</span>
            ) : null}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="apps" className="settings-stack" key={`apps:${refreshKey}`}>
          <div id="tools-apps" className="settings-anchor">
            <OAuthConnectorsPanel canManageOrg={canManage} onChanged={changed} />
          </div>
          <div id="tools-activepieces" className="settings-anchor">
            <ActivepiecesPanel canManageOrg={canManage} />
          </div>
          <div id="tools-web-search" className="settings-anchor">
            <WebSearchPanel canManageOrg={canManage} />
          </div>
        </TabsContent>
        <TabsContent value="mcp" className="settings-stack">
          <McpExtensionsGallery
            currentUserId={currentUserId}
            canManageAllowlist={canManage}
            refreshKey={key}
            stagedMcpbFile={linkedMcpbFile ?? stagedMcpbFile}
            onStagedMcpbConsumed={
              linkedMcpbFile ? () => setLinkedMcpbFile(null) : onStagedMcpbConsumed
            }
            onChanged={changed}
          />
          <McpDeviceSync currentUserId={currentUserId} refreshKey={key} onChanged={changed} />
        </TabsContent>
        <TabsContent value="skills" className="settings-stack">
          {canManage ? <AddFromLink onCheck={checkLink} /> : null}
          <div id="tools-skills" className="settings-anchor">
            <OrgSkills
              key={key}
              canManage={canManage}
              onCheckLink={checkLink}
              onMakeSkill={onMakeSkill}
            />
          </div>
        </TabsContent>
        <TabsContent value="plugins" className="settings-stack">
          {canManage ? <AddFromLink onCheck={checkLink} /> : null}
          <div id="tools-plugins" className="settings-anchor">
            <OrgPlugins key={key} canManage={canManage} onCheckLink={checkLink} />
          </div>
        </TabsContent>
      </Tabs>

      {canManage ? (
        <UnifiedPluginInstaller
          open={installerOpen}
          onOpenChange={setInstallerOpen}
          onCheckLink={checkLink}
          onInstalled={(message, options) => {
            setInstallerNotice(message)
            changed()
            if (options?.openMcpTab) {
              selectTab('mcp')
            }
          }}
        />
      ) : null}

      {importing ? (
        <OrgImportDialog
          request={importing}
          onClose={() => setImporting(null)}
          onAdded={changed}
          onMcpbFile={(file) => {
            setImporting(null)
            setLinkedMcpbFile(file)
            selectTab('mcp')
          }}
        />
      ) : null}
    </div>
  )
}
