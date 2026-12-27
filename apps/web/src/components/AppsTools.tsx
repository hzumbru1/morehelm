import { useState } from 'react'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/index.js'
import type { OrgImportRequest } from '../api.js'
import { ActivepiecesPanel } from './ActivepiecesPanel.js'
import { AddFromLink } from './AddFromLink.js'
import { McpDeviceSync } from './McpDeviceSync.js'
import { McpExtensionsGallery } from './McpExtensionsGallery.js'
import { OAuthConnectorsPanel } from './OAuthConnectorsPanel.js'
import { OrgImportDialog } from './OrgImportDialog.js'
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
  /** Open a new chat that helps write a skill. */
  onMakeSkill: () => void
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
  onMakeSkill,
}: AppsToolsProps) {
  const [tab, setTab] = useState(stagedMcpbFile ? 'mcp' : 'apps')
  // Turning a server on or off changes what each computer holds, and the other way round.
  const [changes, setChanges] = useState(0)
  const [importing, setImporting] = useState<OrgImportRequest | null>(null)
  // A `.mcpb` file read from a release link gets the same review as one from disk.
  const [linkedMcpbFile, setLinkedMcpbFile] = useState<File | null>(null)
  const key = `${refreshKey}:${changes}`
  const changed = () => setChanges((n) => n + 1)

  const checkLink = (url: string) => setImporting({ url })

  return (
    <>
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
          stagedMcpbFile={linkedMcpbFile ?? stagedMcpbFile}
          onStagedMcpbConsumed={linkedMcpbFile ? () => setLinkedMcpbFile(null) : onStagedMcpbConsumed}
          onChanged={changed}
        />
        <McpDeviceSync currentUserId={currentUserId} refreshKey={key} onChanged={changed} />
      </TabsContent>
      <TabsContent value="skills" className="settings-stack">
        {canManage ? <AddFromLink onCheck={checkLink} /> : null}
        <OrgSkills key={key} canManage={canManage} onCheckLink={checkLink} onMakeSkill={onMakeSkill} />
      </TabsContent>
      <TabsContent value="plugins" className="settings-stack">
        {canManage ? <AddFromLink onCheck={checkLink} /> : null}
        <OrgPlugins key={key} canManage={canManage} onCheckLink={checkLink} />
      </TabsContent>
    </Tabs>
    {importing ? (
      <OrgImportDialog
        request={importing}
        onClose={() => setImporting(null)}
        onAdded={changed}
        onMcpbFile={(file) => {
          setImporting(null)
          setLinkedMcpbFile(file)
          setTab('mcp')
        }}
      />
    ) : null}
    </>
  )
}
