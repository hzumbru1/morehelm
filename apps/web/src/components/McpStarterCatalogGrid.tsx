import { useId, useMemo, useState } from 'react'
import type { StarterCatalogItem } from '@morehelm/shared'
import { Banner, Button, EmptyState, Input, Tag } from '../ui/index.js'

export interface McpStarterCatalogGridProps {
  items: readonly StarterCatalogItem[]
  existingSlugs: ReadonlySet<string>
  canManageAllowlist: boolean
  busySlug?: string | null
  onApproveStarter: (item: StarterCatalogItem) => Promise<void> | void
}

const ALL_CATEGORIES = '__all__'

/** What a starter runs, or the address it connects to. */
function getStarterTarget({ mcp }: StarterCatalogItem): string {
  if (!mcp) return ''
  return mcp.type === 'remote' ? mcp.url : [mcp.command, ...mcp.args].join(' ')
}

function getStarterSlug(item: StarterCatalogItem): string {
  return item.mcp?.slug ?? item.id
}

function getAuthBadge(item: StarterCatalogItem): {
  label: string
  tone: 'accent' | 'neutral'
} {
  if (item.execution === 'hub-connector') {
    return item.oauthPresetProvider
      ? { label: 'Requires OAuth 2.1', tone: 'accent' }
      : { label: 'Hub connector', tone: 'accent' }
  }
  const fields = item.mcp?.userConfig ?? []
  if (fields.length > 0) {
    const sensitiveCount = fields.filter((field) => field.sensitive).length
    if (sensitiveCount > 0) {
      return {
        label:
          sensitiveCount === 1
            ? 'Personal API key'
            : `${sensitiveCount} personal keys`,
        tone: 'accent',
      }
    }
    return {
      label: `${fields.length} user field${fields.length === 1 ? '' : 's'}`,
      tone: 'accent',
    }
  }
  if (item.mcp?.credentialHint) {
    return { label: 'Personal API key', tone: 'accent' }
  }
  return { label: 'Zero-config', tone: 'neutral' }
}

/**
 * Filterable 1-click Starter Connector catalog grid for approving curated
 * workspace MCP extensions and hub connectors.
 */
export function McpStarterCatalogGrid({
  items,
  existingSlugs,
  canManageAllowlist,
  busySlug = null,
  onApproveStarter,
}: McpStarterCatalogGridProps) {
  const searchInputId = useId()
  const [selectedCategory, setSelectedCategory] = useState<string>(ALL_CATEGORIES)
  const [searchQuery, setSearchQuery] = useState('')
  const [actionError, setActionError] = useState('')

  const categories = useMemo(() => {
    const counts = new Map<string, number>()
    for (const item of items) {
      counts.set(item.category, (counts.get(item.category) ?? 0) + 1)
    }
    return Array.from(counts.entries()).map(([name, count]) => ({ name, count }))
  }, [items])

  const effectiveCategory =
    selectedCategory === ALL_CATEGORIES ||
    categories.some((cat) => cat.name === selectedCategory)
      ? selectedCategory
      : ALL_CATEGORIES

  const trimmedQuery = searchQuery.trim().toLowerCase()

  const filteredItems = useMemo(() => {
    return items.filter((item) => {
      if (effectiveCategory !== ALL_CATEGORIES && item.category !== effectiveCategory) {
        return false
      }
      if (!trimmedQuery) return true
      const userConfigText = (item.mcp?.userConfig ?? [])
        .map((field) => `${field.label} ${field.key}`)
        .join(' ')
      const haystack = [
        item.name,
        item.id,
        item.category,
        item.description,
        item.execution,
        item.oauthPresetProvider ?? '',
        item.mcp?.slug ?? '',
        getStarterTarget(item),
        userConfigText,
      ]
        .join(' ')
        .toLowerCase()
      return haystack.includes(trimmedQuery)
    })
  }, [items, effectiveCategory, trimmedQuery])

  const approvedCount = useMemo(
    () => items.reduce((count, item) => count + (existingSlugs.has(getStarterSlug(item)) ? 1 : 0), 0),
    [items, existingSlugs],
  )

  const anyBusy = Boolean(busySlug)

  async function handleApproveClick(item: StarterCatalogItem) {
    if (!canManageAllowlist || anyBusy) return
    setActionError('')
    try {
      await onApproveStarter(item)
    } catch (err: unknown) {
      setActionError(
        err instanceof Error ? err.message : `Failed to approve "${item.name}".`,
      )
    }
  }

  function handleResetFilters() {
    setSelectedCategory(ALL_CATEGORIES)
    setSearchQuery('')
  }

  if (items.length === 0) {
    return (
      <EmptyState
        title="No starter connectors available"
        description="Curated starter connectors will appear here when configured."
      />
    )
  }

  return (
    <div className="settings-stack">
      {actionError ? (
        <Banner
          tone="danger"
          action={
            <Button variant="ghost" size="sm" onClick={() => setActionError('')}>
              Dismiss
            </Button>
          }
        >
          {actionError}
        </Banner>
      ) : null}

      <div className="mcp-catalog-toolbar">
        <div className="mcp-catalog-search-row">
          <div className="mcp-catalog-search">
            <label className="sr-only" htmlFor={searchInputId}>
              Search starter connectors
            </label>
            <Input
              id={searchInputId}
              type="search"
              placeholder="Search starter connectors, tools, or auth type…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>
          <span className="muted small" aria-live="polite">
            Showing {filteredItems.length} of {items.length} · {approvedCount} approved
          </span>
        </div>

        <div
          className="mcp-catalog-categories"
          role="group"
          aria-label="Filter starter connectors by category"
        >
          <button
            type="button"
            className={[
              'mcp-catalog-filter-btn',
              effectiveCategory === ALL_CATEGORIES ? 'mcp-catalog-filter-btn-active' : '',
            ]
              .filter(Boolean)
              .join(' ')}
            aria-pressed={effectiveCategory === ALL_CATEGORIES}
            onClick={() => setSelectedCategory(ALL_CATEGORIES)}
          >
            All ({items.length})
          </button>
          {categories.map((category) => {
            const active = effectiveCategory === category.name
            return (
              <button
                key={category.name}
                type="button"
                className={[
                  'mcp-catalog-filter-btn',
                  active ? 'mcp-catalog-filter-btn-active' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                aria-pressed={active}
                onClick={() => setSelectedCategory(category.name)}
              >
                {category.name} ({category.count})
              </button>
            )
          })}
        </div>
      </div>

      {filteredItems.length === 0 ? (
        <EmptyState
          title="No matching starter connectors"
          description="Try a different search term or switch back to All categories."
          action={
            <Button variant="secondary" size="sm" onClick={handleResetFilters}>
              Reset filters
            </Button>
          }
        />
      ) : (
        <div className="mcp-catalog-grid">
          {filteredItems.map((item) => {
            const slug = getStarterSlug(item)
            const approved = existingSlugs.has(slug)
            const isBusy = busySlug === slug || busySlug === item.id
            const authBadge = getAuthBadge(item)
            const userConfig = item.mcp?.userConfig ?? []
            const commandText = getStarterTarget(item)

            return (
              <article
                key={item.id}
                className={[
                  'mcp-catalog-card',
                  approved ? 'mcp-catalog-card-approved' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
              >
                <div className="mcp-catalog-card-body">
                  <div className="settings-inline-row-between">
                    <strong>{item.name}</strong>
                    {approved ? <Tag tone="ok">Approved</Tag> : null}
                  </div>

                  <div className="settings-item-title-row">
                    <Tag tone="neutral">{item.category}</Tag>
                    <Tag tone="neutral">
                      {item.execution === 'hub-connector'
                        ? 'Hub proxy'
                        : item.mcp?.type === 'remote'
                          ? 'Hosted'
                          : 'Device-local'}
                    </Tag>
                    <Tag tone={authBadge.tone}>{authBadge.label}</Tag>
                  </div>

                  <p className="mcp-catalog-card-desc">{item.description}</p>

                  {userConfig.length > 0 ? (
                    <div className="muted small">
                      User fields:{' '}
                      {userConfig
                        .map((field) =>
                          field.required ? `${field.label} (required)` : field.label,
                        )
                        .join(', ')}
                    </div>
                  ) : item.mcp?.credentialHint ? (
                    <div className="muted small">{item.mcp.credentialHint}</div>
                  ) : null}

                  {commandText ? (
                    <code className="mcp-catalog-card-cmd settings-break-all">
                      {commandText}
                    </code>
                  ) : null}
                </div>

                <div className="mcp-catalog-card-footer">
                  <code className="small muted">{slug}</code>
                  {approved ? (
                    <span className="muted small">In workspace allowlist</span>
                  ) : canManageAllowlist ? (
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={anyBusy}
                      aria-busy={isBusy || undefined}
                      onClick={() => void handleApproveClick(item)}
                    >
                      {isBusy
                        ? 'Approving…'
                        : item.execution === 'hub-connector'
                          ? 'Approve & configure'
                          : 'Approve'}
                    </Button>
                  ) : (
                    <span className="muted small">Admin approval required</span>
                  )}
                </div>
              </article>
            )
          })}
        </div>
      )}
    </div>
  )
}
