import { useEffect, useMemo, useState } from 'react'
import type { SearchHit } from '@overseeker/shared'
import { errorMessage, searchChats } from '../api.js'
import { Hint } from './Hint.js'
import { Banner, EmptyState } from '../ui/index.js'

interface SearchPanelProps {
  onClose: () => void
  /**
   * Deep-link into a hit: a conversation hit (or a message hit) selects the
   * conversation and, for a message hit, scrolls to that message; a project
   * hit has no conversation to open, so it is not clickable (see the row).
   */
  onOpenConversation: (conversationId: string, messageId?: string) => void
  /** Open a project's panel context: selects nothing, just closes search. */
  onOpenProject?: (projectId: string) => void
}

/** Debounce between the last keystroke and the search request. */
const DEBOUNCE_MS = 250
/** Shortest query the server searches (mirrors the server minimum). */
const MIN_QUERY_LENGTH = 2

/**
 * Global chat search (`GET /api/search`): full-text search across the
 * conversations, messages and projects of every workspace the user
 * belongs to. Results are grouped by conversation (project hits form
 * their own group), each row shows the server's highlighted snippet, and
 * clicking a conversation/message row navigates to the conversation —
 * message rows also scroll to (and flash) the matched message.
 *
 * The snippet arrives with matches wrapped in `<mark>…</mark>`; it is
 * rendered by splitting on those markers and emitting text nodes, never
 * as HTML, so stored message content cannot inject markup.
 */
export function SearchPanel({ onClose, onOpenConversation, onOpenProject }: SearchPanelProps) {
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SearchHit[] | null>(null)
  const [cold, setCold] = useState(0)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  const trimmed = query.trim()

  useEffect(() => {
    if (trimmed.length < MIN_QUERY_LENGTH) {
      setHits(null)
      setError('')
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    const timer = window.setTimeout(() => {
      searchChats(trimmed)
        .then((response) => {
          if (cancelled) return
          setHits(response.hits); setCold(response.coldConversations ?? 0)
          setError('')
        })
        .catch((err: unknown) => {
          if (!cancelled) setError(errorMessage(err))
        })
        .finally(() => {
          if (!cancelled) setLoading(false)
        })
    }, DEBOUNCE_MS)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [trimmed])

  const groups = useMemo(() => groupHits(hits ?? []), [hits])

  return (
    <section className="drawer search-drawer" aria-label="Search">
      <div className="drawer-header view-header">
        <strong>
          Search{' '}
          <Hint text="Full-text search across your conversations, messages and projects in every workspace you belong to. Supports quoted phrases and -exclusions (web-search syntax)." />
        </strong>
        <span className="spacer" />
        <button type="button" className="ghost" onClick={onClose}>
          Close
        </button>
      </div>

      <div className="search-body">
        <label className="search-field">
          <span className="sr-only">Search conversations, messages and projects</span>
          <input
            type="search"
            value={query}
            autoFocus
            placeholder="Search conversations, messages, projects…"
            aria-label="Search conversations, messages and projects"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') onClose()
            }}
          />
        </label>

        {error ? (
          <Banner tone="danger" role="alert">
            {error}
          </Banner>
        ) : null}

        {hits !== null && cold > 0 ? <p className="muted small">{cold} compressed chat{cold===1?'':'s'} weren&apos;t searched by message text — titles still match, and opening a chat restores it for search.</p> : null}
        {trimmed.length < MIN_QUERY_LENGTH ? (
          <EmptyState
            title="Search your workspace"
            description={`Type at least ${MIN_QUERY_LENGTH} characters to search your conversations, messages and projects.`}
          />
        ) : loading && hits === null ? (
          <p className="empty-hint">Searching…</p>
        ) : hits !== null && hits.length === 0 ? (
          <EmptyState title={`No results for “${trimmed}”`} />
        ) : null}

        {groups.map((group) => (
          <div key={group.key} className="search-group">
            <h3 className="search-group-title">{group.title}</h3>
            <ul className="search-list">
              {group.hits.map((hit) => (
                <SearchHitRow
                  key={`${hit.kind}-${hit.messageId ?? hit.projectId ?? hit.conversationId ?? ''}`}
                  hit={hit}
                  onOpenConversation={onOpenConversation}
                  onOpenProject={onOpenProject}
                />
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  )
}

function SearchHitRow({
  hit,
  onOpenConversation,
  onOpenProject,
}: {
  hit: SearchHit
  onOpenConversation: (conversationId: string, messageId?: string) => void
  onOpenProject?: (projectId: string) => void
}) {
  const meta = [
    hit.kind === 'project' ? 'Project' : hit.kind === 'conversation' ? 'Conversation title' : (hit.role ?? 'message'),
    hit.orgName,
    hit.createdAt ? new Date(hit.createdAt).toLocaleString() : null,
  ]
    .filter(Boolean)
    .join(' · ')

  const content = (
    <>
      <span className="search-snippet">
        <Snippet text={hit.snippet} />
      </span>
      <span className="muted small">{meta}</span>
    </>
  )

  if (hit.kind === 'project') {
    return (
      <li className="search-row">
        {hit.projectId && onOpenProject ? (
          <button
            type="button"
            className="search-hit"
            onClick={() => onOpenProject(hit.projectId as string)}
          >
            {content}
          </button>
        ) : (
          <div className="search-hit static">{content}</div>
        )}
      </li>
    )
  }

  if (!hit.conversationId) return null
  return (
    <li className="search-row">
      <button
        type="button"
        className="search-hit"
        onClick={() => onOpenConversation(hit.conversationId as string, hit.messageId)}
      >
        {content}
      </button>
    </li>
  )
}

/** Render a `ts_headline` snippet: `<mark>` segments become <mark>, the rest stays text. */
export function Snippet({ text }: { text: string }) {
  const parts = text.split(/(<mark>.*?<\/mark>)/g)
  return (
    <>
      {parts.map((part, index) => {
        if (part.startsWith('<mark>') && part.endsWith('</mark>')) {
          return <mark key={index}>{part.slice(6, -7)}</mark>
        }
        return <span key={index}>{part}</span>
      })}
    </>
  )
}

interface SearchGroup {
  key: string
  title: string
  hits: SearchHit[]
}

/**
 * Group hits for display: message/conversation hits by conversation
 * (best rank first, groups ordered by their best hit), project hits in
 * one trailing group.
 */
function groupHits(hits: SearchHit[]): SearchGroup[] {
  const byConversation = new Map<string, SearchGroup>()
  const projects: SearchHit[] = []
  for (const hit of hits) {
    if (hit.kind === 'project') {
      projects.push(hit)
      continue
    }
    const key = hit.conversationId ?? hit.title
    const group = byConversation.get(key) ?? {
      key: `conversation-${key}`,
      title: hit.conversationTitle ?? hit.title,
      hits: [],
    }
    group.hits.push(hit)
    byConversation.set(key, group)
  }
  const groups = [...byConversation.values()].sort(
    (a, b) => Math.max(...b.hits.map((h) => h.rank)) - Math.max(...a.hits.map((h) => h.rank)),
  )
  if (projects.length > 0) groups.push({ key: 'projects', title: 'Projects', hits: projects })
  return groups
}
