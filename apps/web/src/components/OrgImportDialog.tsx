import { useEffect, useState } from 'react'
import type { OrgImportContentPreview, OrgImportPreview, OrgImportState } from '@morehelm/shared'
import {
  addOrgImport,
  errorMessage,
  previewOrgImport,
  saveMcpServer,
  type OrgImportRequest,
} from '../api.js'
import { Banner, Button, Dialog, Tag } from '../ui/index.js'

interface OrgImportDialogProps {
  request: OrgImportRequest
  onClose: () => void
  onAdded?: () => void
  /** Hands a `.mcpb` file over to the MCP servers tab, which has its own review. */
  onMcpbFile?: (file: File) => void
}

const STATE_TAG = {
  new: { tone: 'accent', label: 'New' },
  same: { tone: 'neutral', label: 'You have this' },
  changed: { tone: 'warn', label: 'Replaces yours' },
} as const

function StateTag({ state }: { state: OrgImportState }) {
  return <Tag tone={STATE_TAG[state].tone}>{STATE_TAG[state].label}</Tag>
}

/**
 * Everything a link or a chat-written skill holds, as plain text, before any of
 * it is saved. Add saves the same commit that is shown here.
 */
export function OrgImportDialog({ request, onClose, onAdded, onMcpbFile }: OrgImportDialogProps) {
  const [current, setCurrent] = useState(request)
  const [preview, setPreview] = useState<OrgImportPreview | null>(null)
  const [error, setError] = useState('')
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<{ added: string; servers: string[]; failed: string[] } | null>(null)

  useEffect(() => {
    let active = true
    setPreview(null)
    setError('')
    setAsking(false)
    previewOrgImport(current)
      .then((loaded) => {
        if (!active) return
        if (loaded.kind === 'mcpb' && onMcpbFile) {
          const bytes = Uint8Array.from(atob(loaded.archiveBase64), (char) => char.charCodeAt(0))
          onMcpbFile(new File([bytes], loaded.filename))
        } else setPreview(loaded)
      })
      .catch((err: unknown) => {
        if (active) setError(errorMessage(err))
      })
    return () => {
      active = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current])

  async function handleAdd(content: OrgImportContentPreview) {
    if (content.replaces.length > 0 && !asking) {
      setAsking(true)
      return
    }
    setBusy(true)
    setError('')
    try {
      const saved = await addOrgImport({
        ...(content.source ? { url: content.source.link } : current),
        replace: content.replaces,
      })
      const servers: string[] = []
      const failed: string[] = []
      for (const server of content.mcpServers.filter((item) =>
        saved.newMcpServers.includes(item.slug),
      )) {
        try {
          await saveMcpServer(server.slug, {
            type: server.type,
            ...(server.type === 'remote'
              ? { url: server.url }
              : { command: [server.command ?? '', ...(server.args ?? [])] }),
            enabled: false,
            ...(server.userConfig ? { userConfig: server.userConfig } : {}),
          })
          servers.push(server.slug)
        } catch (err) {
          failed.push(`${server.slug} (${errorMessage(err)})`)
        }
      }
      setDone({ added: [saved.plugin, ...saved.skills].filter(Boolean).join(', '), servers, failed })
      onAdded?.()
    } catch (err) {
      setAsking(false)
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const content = preview?.kind === 'content' ? preview : null
  const canAdd =
    content !== null && !content.upToDate && content.skills.length + content.mcpServers.length > 0
  const isUpdate = content !== null && content.replaces.length > 0

  return (
    <Dialog
      open
      size="lg"
      dismissible={!busy}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      title={preview?.kind === 'choose' ? `Choose a plugin from ${preview.name}` : 'Check before you add'}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={asking ? () => setAsking(false) : onClose}>
            {asking ? 'Back' : done || content?.upToDate ? 'Close' : 'Cancel'}
          </Button>
          {canAdd && !done ? (
            <Button variant={asking ? 'danger' : 'primary'} disabled={busy} onClick={() => void handleAdd(content)}>
              {busy ? 'Adding…' : asking ? 'Yes, replace' : isUpdate ? 'Update' : 'Add'}
            </Button>
          ) : null}
        </>
      }
    >
      <div className="settings-stack">
        {error ? <Banner tone="danger">{error}</Banner> : null}
        {!preview && !error ? (
          <p className="muted small settings-zero-margin" role="status">
            Reading…
          </p>
        ) : null}

        {done ? (
          <>
            {done.added ? <Banner tone="ok">Added {done.added}.</Banner> : null}
            {done.servers.length > 0 ? (
              <Banner tone="accent">
                These MCP servers were added but are turned off: {done.servers.join(', ')}. To use one,
                open MCP servers, choose Edit and turn on Available.
              </Banner>
            ) : null}
            {done.failed.length > 0 ? (
              <Banner tone="danger">
                These MCP servers could not be added: {done.failed.join('; ')}. Add them by hand under
                MCP servers.
              </Banner>
            ) : null}
          </>
        ) : asking && content ? (
          <Banner tone="warn">
            This replaces what you have now, with any changes made to it here:{' '}
            {content.replaces.map((name) => name.replace(':', ' ')).join(', ')}.
          </Banner>
        ) : preview?.kind === 'choose' ? (
          <ul className="import-list">
            {preview.plugins.map((plugin) => (
              <li key={plugin.name} className="settings-inline-row-between">
                <div className="settings-item-main settings-grow">
                  <strong>{plugin.name}</strong>
                  <span className="muted small">
                    {plugin.link
                      ? plugin.description
                      : `Kept in another place: ${plugin.elsewhere}. Paste a link to it instead.`}
                  </span>
                </div>
                {plugin.link ? (
                  <Button
                    size="sm"
                    aria-label={`Look at ${plugin.name}`}
                    onClick={() => setCurrent({ url: plugin.link! })}
                  >
                    Look
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : content ? (
          <ImportContent content={content} />
        ) : null}
      </div>
    </Dialog>
  )
}

function ImportContent({ content }: { content: OrgImportContentPreview }) {
  const { source, plugin } = content
  return (
    <>
      {content.upToDate ? <Banner tone="ok">Up to date. You already have all of this.</Banner> : null}
      {content.skills.some((skill) => skill.hiddenText) ? (
        <Banner tone="danger">
          A skill here has hidden characters that you cannot see but an agent reads. Do not add it unless
          you know why they are there.
        </Banner>
      ) : null}
      {source?.anyAuthor ? (
        <Banner tone="warn">
          This link names one exact commit or proposed change. GitHub shows those under this repository’s
          name even when someone else wrote them. Check who wrote it before you add it.
        </Banner>
      ) : null}
      {source ? (
        <p className="muted small settings-zero-margin settings-break-all">
          From{' '}
          <a
            href={`https://github.com/${source.repo}/tree/${source.commit}`}
            target="_blank"
            rel="noreferrer noopener"
          >
            {source.repo}
          </a>
          , commit <code>{source.commit}</code>
        </p>
      ) : null}

      {plugin ? (
        <div className="settings-item-main">
          <div className="settings-item-title-row">
            <strong>{plugin.name}</strong>
            <Tag tone="neutral">Plugin v{plugin.version}</Tag>
            <StateTag state={plugin.state} />
          </div>
          {plugin.description ? <span className="muted small">{plugin.description}</span> : null}
        </div>
      ) : null}

      {content.skills.length > 0 ? (
        <section className="settings-stack-sm" aria-label="Skills">
          <h4 className="settings-zero-margin">
            {content.skills.length === 1 ? '1 skill' : `${content.skills.length} skills`}
          </h4>
          <p className="muted small settings-zero-margin">
            Agents follow this text for everyone in the workspace. Read it first.
          </p>
          {content.skills.map((skill) => (
            <details key={skill.slug} className="import-skill" open={content.skills.length === 1}>
              <summary>
                <strong>{skill.name}</strong> <Tag tone="neutral">@{skill.slug}</Tag>{' '}
                <StateTag state={skill.state} />
                {skill.description ? <span className="muted small">{skill.description}</span> : null}
              </summary>
              <pre className="import-text" tabIndex={0} aria-label={`Text of ${skill.name}`}>
                {skill.content}
              </pre>
            </details>
          ))}
        </section>
      ) : null}

      {content.mcpServers.length > 0 ? (
        <section className="settings-stack-sm" aria-label="MCP servers">
          <h4 className="settings-zero-margin">MCP servers it wants</h4>
          <ul className="import-list">
            {content.mcpServers.map((server) => (
              <li key={server.slug} className="settings-item-main">
                <div className="settings-item-title-row">
                  <strong>{server.slug}</strong>
                  <Tag tone="neutral">{server.exists ? 'You have this' : 'Starts turned off'}</Tag>
                </div>
                <code className="settings-break-all">
                  {server.type === 'remote' ? server.url : [server.command, ...(server.args ?? [])].join(' ')}
                </code>
                <span className="muted small">
                  {server.exists
                    ? 'A server with this name is already here. It stays as it is.'
                    : server.type === 'remote'
                      ? 'Sends requests to this address when it is on.'
                      : 'Runs this command on a computer when it is on.'}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {content.notTaken.length > 0 ? (
        <section className="settings-stack-sm" aria-label="Not added">
          <h4 className="settings-zero-margin">Not added</h4>
          <p className="muted small settings-zero-margin">
            Only text is added, never anything that runs. Steps that need these parts will not work.
          </p>
          <ul className="import-list">
            {content.notTaken.map((group) => (
              <li key={group.label} className="settings-item-main">
                <span>
                  {group.label} ({group.total})
                </span>
                <span className="muted small settings-break-all">
                  {group.items.join(', ')}
                  {group.total > group.items.length ? ` and ${group.total - group.items.length} more` : ''}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {content.skills.length + content.mcpServers.length === 0 ? (
        <Banner tone="warn">There is nothing here that can be added.</Banner>
      ) : null}
    </>
  )
}
