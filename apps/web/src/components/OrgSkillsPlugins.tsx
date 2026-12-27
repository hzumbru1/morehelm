import { useEffect, useRef, useState } from 'react'
import type { ChangeEvent, FormEvent } from 'react'
import type { OrgPlugin, OrgSkill } from '@morehelm/shared'
import {
  deleteOrgPlugin,
  deleteOrgSkill,
  errorMessage,
  importOrgSkillBundle,
  listOrgPlugins,
  listOrgSkills,
  saveOrgPlugin,
  saveOrgSkill,
} from '../api.js'
import { Banner, Button, ButtonGroup, DataTable, EmptyState, SectionCard, Switch, Tag } from '../ui/index.js'

function parseCsvList(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

function parseSkillMarkdownFile(fileName: string, raw: string): {
  slug: string
  name: string
  description: string
  content: string
} {
  let fmName = ''
  let fmDesc = ''
  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (fm && fm[1]) {
    const nameMatch = fm[1].match(/^name:\s*(.+)$/m)
    const descMatch = fm[1].match(/^description:\s*(.+)$/m)
    if (nameMatch?.[1]) fmName = nameMatch[1].trim().replace(/^["']|["']$/g, '')
    if (descMatch?.[1]) fmDesc = descMatch[1].trim().replace(/^["']|["']$/g, '')
  }
  const headingMatch = raw.match(/^#\s+(.+)$/m)
  const baseName = fileName.replace(/\.(md|markdown|txt)$/i, '')
  const derivedName = fmName || headingMatch?.[1]?.trim() || baseName
  const slugSource = fmName || (baseName.toLowerCase() === 'skill' ? derivedName : baseName)
  const slug =
    slugSource
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'org-skill'
  return {
    slug,
    name: derivedName.slice(0, 120),
    description: fmDesc.slice(0, 500),
    content: raw,
  }
}

/** The workspace's skills: instructions an agent can follow. Everyone sees them; owners and admins change them. */
export function OrgSkills({ canManage }: { canManage: boolean }) {
  const skillFileInputRef = useRef<HTMLInputElement | null>(null)
  const [skills, setSkills] = useState<OrgSkill[]>([])
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [adding, setAdding] = useState(false)
  const [skillSlug, setSkillSlug] = useState('')
  const [skillName, setSkillName] = useState('')
  const [skillDesc, setSkillDesc] = useState('')
  const [skillContent, setSkillContent] = useState('')

  async function reload() {
    try {
      setSkills(await listOrgSkills())
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  useEffect(() => {
    void reload()
  }, [])

  async function handleSaveSkill(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const saved = await saveOrgSkill(skillSlug.trim(), {
        name: skillName.trim(),
        description: skillDesc.trim(),
        content: skillContent,
      })
      setNotice(`Saved ${saved.name}. Type @${saved.slug} in a chat to use it.`)
      setSkillSlug('')
      setSkillName('')
      setSkillDesc('')
      setSkillContent('')
      setAdding(false)
      await reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleToggleSkill(skill: OrgSkill) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await saveOrgSkill(skill.slug, { enabled: !skill.enabled })
      await reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleDeleteSkill(slug: string) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await deleteOrgSkill(slug)
      setNotice(`Deleted ${slug}.`)
      await reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleUploadSkills(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''
    if (files.length === 0 || busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const parsed = await Promise.all(
        files.map(async (file) => parseSkillMarkdownFile(file.name, await file.text())),
      )
      const res = await importOrgSkillBundle({ skills: parsed })
      setNotice(
        `Added ${res.imported} skill${res.imported === 1 ? '' : 's'}.`,
      )
      await reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      {error ? <Banner tone="danger">{error}</Banner> : null}
      {notice ? <Banner tone="ok">{notice}</Banner> : null}

      <SectionCard
        title="Skills"
        description="Instructions your agents can follow, such as how you review code or write a report. Type @ in a chat to use one."
        actions={canManage ? (
          <>
            <input
              ref={skillFileInputRef}
              type="file"
              multiple
              accept=".md,.markdown,.txt"
              aria-label="Upload SKILL.md files"
              hidden
              onChange={(e) => void handleUploadSkills(e)}
            />
            <button
              type="button"
              className="secondary small"
              disabled={busy}
              onClick={() => skillFileInputRef.current?.click()}
            >
              Add from files
            </button>
            <Button variant="primary" size="sm" onClick={() => setAdding(true)}>
              New skill
            </Button>
          </>
        ) : null}
      >
        {skills.length === 0 ? (
          <EmptyState
            title="No skills yet"
            description={canManage ? 'Write one, or add SKILL.md files you already have.' : 'An owner or admin adds them, and then they show up here.'}
          />
        ) : (
          <DataTable ariaLabel="Skills">
            <thead>
              <tr>
                <th scope="col">Skill</th>
                <th scope="col">Use it with</th>
                <th scope="col">Version</th>
                <th scope="col">On</th>
                {canManage ? <th scope="col">Actions</th> : null}
              </tr>
            </thead>
            <tbody>
              {skills.map((skill) => (
                <tr key={skill.slug}>
                  <td>
                    <div className="settings-item-main">
                      <strong>{skill.name}</strong>
                      {skill.description ? (
                        <span className="muted small">{skill.description}</span>
                      ) : null}
                    </div>
                  </td>
                  <td>
                    <Tag tone="neutral">@{skill.slug}</Tag>
                  </td>
                  <td>
                    <Tag tone="neutral">v{skill.version}</Tag>
                  </td>
                  <td>
                    {canManage ? (
                      <Switch
                        checked={skill.enabled}
                        ariaLabel={`${skill.name} is on`}
                        disabled={busy}
                        onCheckedChange={() => void handleToggleSkill(skill)}
                      />
                    ) : (
                      <Tag tone={skill.enabled ? 'ok' : 'neutral'}>{skill.enabled ? 'On' : 'Off'}</Tag>
                    )}
                  </td>
                  {canManage ? (
                    <td className="member-actions">
                    <ButtonGroup align="end">
                      <button
                        type="button"
                        className="ghost small"
                        disabled={busy}
                        onClick={() => {
                          setSkillSlug(skill.slug)
                          setSkillName(skill.name)
                          setSkillDesc(skill.description)
                          setSkillContent(skill.content)
                          setAdding(true)
                        }}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="ghost small danger"
                        disabled={busy}
                        onClick={() => void handleDeleteSkill(skill.slug)}
                      >
                        Delete
                      </button>
                    </ButtonGroup>
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </DataTable>
        )}

        {canManage && adding ? (
        <form className="settings-stack-sm" onSubmit={(e) => void handleSaveSkill(e)}>
          <div className="settings-inline-row">
            <input
              className="settings-grow-sm"
              placeholder="Short name, e.g. release-check"
              aria-label="Skill slug"
              value={skillSlug}
              onChange={(e) => setSkillSlug(e.target.value)}
              required
            />
            <input
              className="settings-grow-sm"
              placeholder="Title"
              aria-label="Skill display name"
              value={skillName}
              onChange={(e) => setSkillName(e.target.value)}
              required
            />
            <input
              className="settings-grow"
              placeholder="Short description"
              aria-label="Skill short description"
              value={skillDesc}
              onChange={(e) => setSkillDesc(e.target.value)}
            />
          </div>
          <textarea
            rows={5}
            placeholder="What the agent should do, step by step"
            aria-label="Skill instructions markdown"
            value={skillContent}
            onChange={(e) => setSkillContent(e.target.value)}
            required
          />
          <ButtonGroup>
            <button type="submit" className="primary small" disabled={busy}>
              {busy ? 'Saving…' : 'Save skill'}
            </button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setSkillSlug('')
                setSkillName('')
                setSkillDesc('')
                setSkillContent('')
                setAdding(false)
              }}
            >
              Cancel
            </Button>
          </ButtonGroup>
        </form>
        ) : null}
      </SectionCard>
    </>
  )
}

/** Plugins: MCP servers, skills and rules switched on together. */
export function OrgPlugins({ canManage }: { canManage: boolean }) {
  const [plugins, setPlugins] = useState<OrgPlugin[]>([])
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [adding, setAdding] = useState(false)
  const [pluginSlug, setPluginSlug] = useState('')
  const [pluginName, setPluginName] = useState('')
  const [pluginDesc, setPluginDesc] = useState('')
  const [pluginVersion, setPluginVersion] = useState('1.0.0')
  const [pluginMcps, setPluginMcps] = useState('')
  const [pluginSkills, setPluginSkills] = useState('')
  const [pluginRules, setPluginRules] = useState('')

  async function reload() {
    try {
      setPlugins(await listOrgPlugins())
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  useEffect(() => {
    void reload()
  }, [])

  async function handleSavePlugin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const saved = await saveOrgPlugin(pluginSlug.trim(), {
        name: pluginName.trim(),
        description: pluginDesc.trim(),
        version: pluginVersion.trim() || '1.0.0',
        mcpServers: parseCsvList(pluginMcps),
        skillSlugs: parseCsvList(pluginSkills),
        rulesMarkdown: pluginRules,
      })
      setNotice(`Saved ${saved.name}.`)
      setPluginSlug('')
      setPluginName('')
      setPluginDesc('')
      setPluginVersion('1.0.0')
      setPluginMcps('')
      setPluginSkills('')
      setPluginRules('')
      setAdding(false)
      await reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleTogglePlugin(plugin: OrgPlugin) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await saveOrgPlugin(plugin.slug, { enabled: !plugin.enabled })
      await reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleDeletePlugin(slug: string) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await deleteOrgPlugin(slug)
      setNotice(`Deleted ${slug}.`)
      await reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      {error ? <Banner tone="danger">{error}</Banner> : null}
      {notice ? <Banner tone="ok">{notice}</Banner> : null}

      <SectionCard
        title="Plugins"
        description="MCP servers, skills and rules that are switched on together."
        actions={canManage ? (
          <Button variant="primary" size="sm" onClick={() => setAdding(true)}>
            New plugin
          </Button>
        ) : null}
      >
        {plugins.length === 0 ? (
          <EmptyState
            title="No plugins yet"
            description={canManage ? 'Group the servers and skills people use together.' : 'An owner or admin adds them, and then they show up here.'}
          />
        ) : (
          <DataTable ariaLabel="Plugins">
            <thead>
              <tr>
                <th scope="col">Plugin</th>
                <th scope="col">Version</th>
                <th scope="col">Includes</th>
                <th scope="col">On</th>
                {canManage ? <th scope="col">Actions</th> : null}
              </tr>
            </thead>
            <tbody>
              {plugins.map((plugin) => (
                <tr key={plugin.slug}>
                  <td>
                    <div className="settings-item-main">
                      <div className="settings-item-title-row">
                        <strong>{plugin.name}</strong>
                        <Tag tone="neutral">{plugin.slug}</Tag>
                      </div>
                      {plugin.description ? (
                        <span className="muted small">{plugin.description}</span>
                      ) : null}
                    </div>
                  </td>
                  <td>
                    <Tag tone="neutral">v{plugin.version}</Tag>
                  </td>
                  <td>
                    <div className="settings-item-main">
                      {plugin.mcpServers.length > 0 ? (
                        <span className="muted small">MCPs: {plugin.mcpServers.join(', ')}</span>
                      ) : null}
                      {plugin.skillSlugs.length > 0 ? (
                        <span className="muted small">Skills: {plugin.skillSlugs.join(', ')}</span>
                      ) : null}
                      {plugin.mcpServers.length === 0 && plugin.skillSlugs.length === 0 ? (
                        <span className="muted small">—</span>
                      ) : null}
                    </div>
                  </td>
                  <td>
                    {canManage ? (
                      <Switch
                        checked={plugin.enabled}
                        ariaLabel={`${plugin.name} is on`}
                        disabled={busy}
                        onCheckedChange={() => void handleTogglePlugin(plugin)}
                      />
                    ) : (
                      <Tag tone={plugin.enabled ? 'ok' : 'neutral'}>{plugin.enabled ? 'On' : 'Off'}</Tag>
                    )}
                  </td>
                  {canManage ? (
                    <td className="member-actions">
                    <ButtonGroup align="end">
                      <button
                        type="button"
                        className="ghost small"
                        disabled={busy}
                        onClick={() => {
                          setPluginSlug(plugin.slug)
                          setPluginName(plugin.name)
                          setPluginDesc(plugin.description)
                          setPluginVersion(plugin.version)
                          setPluginMcps(plugin.mcpServers.join(', '))
                          setPluginSkills(plugin.skillSlugs.join(', '))
                          setPluginRules(plugin.rulesMarkdown)
                          setAdding(true)
                        }}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="ghost small danger"
                        disabled={busy}
                        onClick={() => void handleDeletePlugin(plugin.slug)}
                      >
                        Delete
                      </button>
                    </ButtonGroup>
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </DataTable>
        )}

        {canManage && adding ? (
        <form className="settings-stack-sm" onSubmit={(e) => void handleSavePlugin(e)}>
          <div className="settings-inline-row">
            <input
              className="settings-grow-sm"
              placeholder="Short name, e.g. release-eng"
              aria-label="Plugin slug"
              value={pluginSlug}
              onChange={(e) => setPluginSlug(e.target.value)}
              required
            />
            <input
              className="settings-grow"
              placeholder="Title"
              aria-label="Plugin display name"
              value={pluginName}
              onChange={(e) => setPluginName(e.target.value)}
              required
            />
            <input
              className="settings-version-input"
              placeholder="Version (1.0.0)"
              aria-label="Plugin version"
              value={pluginVersion}
              onChange={(e) => setPluginVersion(e.target.value)}
            />
          </div>
          <div className="settings-inline-row">
            <input
              className="settings-grow"
              placeholder="MCP servers, by name, with commas"
              aria-label="MCP server names"
              value={pluginMcps}
              onChange={(e) => setPluginMcps(e.target.value)}
            />
            <input
              className="settings-grow"
              placeholder="Skills, by short name, with commas"
              aria-label="Skill slugs"
              value={pluginSkills}
              onChange={(e) => setPluginSkills(e.target.value)}
            />
          </div>
          <input
            placeholder="Description"
            aria-label="Plugin description"
            value={pluginDesc}
            onChange={(e) => setPluginDesc(e.target.value)}
          />
          <textarea
            rows={4}
            placeholder="Rules every chat with this plugin should follow (optional)"
            aria-label="Plugin rules markdown"
            value={pluginRules}
            onChange={(e) => setPluginRules(e.target.value)}
          />
          <ButtonGroup>
            <button type="submit" className="primary small" disabled={busy}>
              {busy ? 'Saving…' : 'Save plugin'}
            </button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setPluginSlug('')
                setPluginName('')
                setPluginDesc('')
                setPluginVersion('1.0.0')
                setPluginMcps('')
                setPluginSkills('')
                setPluginRules('')
                setAdding(false)
              }}
            >
              Cancel
            </Button>
          </ButtonGroup>
        </form>
        ) : null}
      </SectionCard>
    </>
  )
}
