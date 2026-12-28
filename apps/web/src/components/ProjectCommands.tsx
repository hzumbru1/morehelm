import { useCallback, useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import type { Conversation, Project, ProjectCommand } from '@morehelm/shared'
import { ApiError, errorMessage, prepareProjectCommand, updateProject } from '../api.js'
import {
  Banner,
  Button,
  ButtonGroup,
  Dialog,
  DropdownMenu,
  DropdownMenuItem,
  Field,
  Input,
  SectionCard,
  Switch,
  Tag,
} from '../ui/index.js'
import { isWorktreeFolder } from './ChatWorktree.js'

// Chats that just got a worktree and still owe it the project's setup command.
const pendingSetup = new Set<string>()
export const queueWorktreeSetup = (conversationId: string): void => void pendingSetup.add(conversationId)

/** The chat's "Run" menu, with approval for text someone else wrote. */
export function ChatCommands({
  conversation,
  project,
  canPreview,
  onRun,
  onPreview,
  onError,
}: {
  conversation: Conversation
  project: Project | undefined
  canPreview: boolean
  onRun: (command: ProjectCommand, input: string) => void
  onPreview: (url: string) => void
  onError: (message: string) => void
}) {
  const [asking, setAsking] = useState<{ command: ProjectCommand; text: string } | null>(null)
  const commands = project?.commands ?? []

  async function run(command: ProjectCommand, approved?: string) {
    setAsking(null)
    onError('')
    try {
      const { input } = await prepareProjectCommand(conversation.id, command.id, approved)
      onRun(command, input)
    } catch (err) {
      const text = err instanceof ApiError ? (err.data as { approve?: unknown } | undefined)?.approve : undefined
      if (typeof text === 'string') setAsking({ command, text })
      else onError(errorMessage(err))
    }
  }

  const setup = commands.find((command) => command.setup)
  useEffect(() => {
    if (!isWorktreeFolder(conversation.cwd) || !pendingSetup.delete(conversation.id)) return
    if (setup) void run(setup)
    // Only when this chat lands in its worktree.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversation.id, conversation.cwd])

  if (commands.length === 0) return null
  return (
    <>
      <DropdownMenu
        ariaLabel="Project commands"
        className="project-command-menu"
        trigger={
          <Button variant="ghost" size="sm" disabled={Boolean(conversation.archivedAt)}>
            Run
          </Button>
        }
      >
        {commands.map((command) => (
          <DropdownMenuItem key={command.id} onClick={() => void run(command)}>
            <span className="project-command">
              <span>{command.name}</span>
              <code className="muted small">{command.command}</code>
            </span>
          </DropdownMenuItem>
        ))}
        {canPreview
          ? commands.map((command) =>
              command.previewUrl ? (
                <DropdownMenuItem key={`preview-${command.id}`} onClick={() => onPreview(command.previewUrl!)}>
                  <span className="project-command">
                    <span>Open preview: {command.name}</span>
                    <code className="muted small">{command.previewUrl}</code>
                  </span>
                </DropdownMenuItem>
              ) : null,
            )
          : null}
      </DropdownMenu>
      <Dialog
        open={asking !== null}
        onOpenChange={(open) => !open && setAsking(null)}
        title={`Run “${asking?.command.name ?? ''}”?`}
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setAsking(null)}>
              Cancel
            </Button>
            <Button variant="primary" onClick={() => asking && void run(asking.command, asking.text)}>
              Run it
            </Button>
          </>
        }
      >
        <p>Someone else wrote this command. It runs on your computer, so read it first.</p>
        <pre className="project-command-text">{asking?.text}</pre>
        <p className="muted small project-command-text">in {conversation.cwd}</p>
      </Dialog>
    </>
  )
}

const BLANK = { id: '', name: '', command: '', previewUrl: '', setup: false }

/** Manage a project's saved commands. */
export function ProjectCommandsCard({ project, onSaved }: { project: Project; onSaved: () => void }) {
  const canEdit = project.access !== 'use'
  const commands = project.commands ?? []
  const [draft, setDraft] = useState(BLANK)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    setDraft(BLANK)
    setError('')
  }, [project.id])

  const save = useCallback(
    async (next: Array<Partial<ProjectCommand>>) => {
      setBusy(true)
      setError('')
      try {
        await updateProject(project.id, { commands: next })
        setDraft(BLANK)
        onSaved()
      } catch (err) {
        setError(errorMessage(err))
      } finally {
        setBusy(false)
      }
    },
    [project.id, onSaved],
  )

  function submit(event: FormEvent) {
    event.preventDefault()
    const rest = commands.map((c) => (draft.setup ? { ...c, setup: false } : c))
    void save(draft.id ? rest.map((c) => (c.id === draft.id ? draft : c)) : [...rest, draft])
  }

  return (
    <SectionCard
      title="Project commands"
      description="Run from a chat in this project, in the chat's folder on your computer. You are shown a command someone else wrote before it runs."
    >
      {commands.length > 0 ? (
        <ul className="project-command-list">
          {commands.map((command) => (
            <li key={command.id}>
              <div className="project-command">
                <span className="settings-item-title-row">
                  <strong>{command.name}</strong>
                  {command.setup ? <Tag tone="neutral">New worktree</Tag> : null}
                </span>
                <code className="small">{command.command}</code>
                {command.previewUrl ? <span className="muted small">{command.previewUrl}</span> : null}
              </div>
              {canEdit ? (
                <ButtonGroup>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    aria-label={`Edit ${command.name}`}
                    onClick={() => setDraft({ ...BLANK, ...command })}
                  >
                    Edit
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    aria-label={`Delete ${command.name}`}
                    onClick={() => void save(commands.filter((c) => c.id !== command.id))}
                  >
                    Delete
                  </Button>
                </ButtonGroup>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted small">No commands yet.</p>
      )}
      {error ? <Banner tone="danger">{error}</Banner> : null}
      {canEdit ? (
        <form className="stack" onSubmit={submit}>
          <Field label="Command name" htmlFor="project-command-name">
            <Input
              id="project-command-name"
              value={draft.name}
              required
              maxLength={80}
              placeholder="Run tests"
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            />
          </Field>
          <Field label="Command" htmlFor="project-command-line">
            <Input
              id="project-command-line"
              value={draft.command}
              required
              maxLength={2000}
              spellCheck={false}
              autoComplete="off"
              placeholder="npm test"
              onChange={(event) => setDraft({ ...draft, command: event.target.value })}
            />
          </Field>
          <Field label="Preview URL (optional)" htmlFor="project-command-url" hint="Where its dev server answers on the computer.">
            <Input
              id="project-command-url"
              type="url"
              value={draft.previewUrl}
              placeholder="http://localhost:3000"
              onChange={(event) => setDraft({ ...draft, previewUrl: event.target.value })}
            />
          </Field>
          <Switch
            label="Run after a chat gets its own worktree"
            description="For setup such as installing dependencies."
            checked={draft.setup}
            onCheckedChange={(setup) => setDraft({ ...draft, setup })}
          />
          <ButtonGroup>
            <Button type="submit" variant="primary" disabled={busy}>
              {draft.id ? 'Save command' : 'Add command'}
            </Button>
            {draft.id ? (
              <Button variant="ghost" onClick={() => setDraft(BLANK)}>
                Cancel edit
              </Button>
            ) : null}
          </ButtonGroup>
        </form>
      ) : null}
    </SectionCard>
  )
}
