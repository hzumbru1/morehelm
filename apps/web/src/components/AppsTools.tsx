import { useState } from 'react'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/index.js'
import { ActivepiecesPanel } from './ActivepiecesPanel.js'
import { McpDeviceSync } from './McpDeviceSync.js'
import { McpExtensionsGallery } from './McpExtensionsGallery.js'
import { OAuthConnectorsPanel } from './OAuthConnectorsPanel.js'
import { OrgPlugins, OrgSkills } from './OrgSkillsPlugins.js'
import { WebSearchPanel } from './WebSearchPanel.js'

export interface AppsToolsProps {
  currentUserId?: string
  /** Owners and admins add tools and choose who can use them. */
  canManage: boolean
  /** Bumped by the Settings refresh button. */
  refreshKey: number
  /** `.mcpb` file opened through MoreHelm Desktop. */
  stagedMcpbFile?: File | null
  onStagedMcpbConsumed?: () => void
}

/**
 * Settings → Apps & tools: the one place for everything an agent can use.
 * Every member sees it; adding and removing is for owners and admins.
 */
export function AppsTools({
  currentUserId,
  canManage,
  refreshKey,
  stagedMcpbFile = null,
  onStagedMcpbConsumed,
}: AppsToolsProps) {
  const [tab, setTab] = useState(stagedMcpbFile ? 'mcp' : 'apps')
  // Turning a server on or off changes what each computer holds, and the other way round.
  const [changes, setChanges] = useState(0)
  const key = `${refreshKey}:${changes}`
  const changed = () => setChanges((n) => n + 1)

  return (
    <Tabs value={tab} onValueChange={setTab} className="settings-subtabs">
      <TabsList className="settings-subtabs-list" aria-label="Apps and tools">
        <TabsTrigger value="apps" onClick={() => setTab('apps')}>Apps</TabsTrigger>
        <TabsTrigger value="mcp" onClick={() => setTab('mcp')}>MCP servers</TabsTrigger>
        <TabsTrigger value="skills" onClick={() => setTab('skills')}>Skills</TabsTrigger>
        <TabsTrigger value="plugins" onClick={() => setTab('plugins')}>Plugins</TabsTrigger>
      </TabsList>
      <TabsContent value="apps" className="settings-stack" key={`apps:${refreshKey}`}>
        <OAuthConnectorsPanel canManageOrg={canManage} />
        <ActivepiecesPanel canManageOrg={canManage} />
        <WebSearchPanel canManageOrg={canManage} />
      </TabsContent>
      <TabsContent value="mcp" className="settings-stack">
        <McpExtensionsGallery
          currentUserId={currentUserId}
          canManageAllowlist={canManage}
          refreshKey={key}
          stagedMcpbFile={stagedMcpbFile}
          onStagedMcpbConsumed={onStagedMcpbConsumed}
          onChanged={changed}
        />
        <McpDeviceSync currentUserId={currentUserId} refreshKey={key} onChanged={changed} />
      </TabsContent>
      <TabsContent value="skills" className="settings-stack" key={`skills:${refreshKey}`}>
        <OrgSkills canManage={canManage} />
      </TabsContent>
      <TabsContent value="plugins" className="settings-stack" key={`plugins:${refreshKey}`}>
        <OrgPlugins canManage={canManage} />
      </TabsContent>
    </Tabs>
  )
}
