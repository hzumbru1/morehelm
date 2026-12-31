import { useMemo, useState, type ReactNode } from 'react'
import type { HostedMcpServerStatus, StarterCatalogItem } from '@morehelm/shared'
import { STARTER_MCP_CATALOG } from '@morehelm/shared'
import {
  CATALOG_FILTER_TABS,
  filterStarterCatalog,
  resolveCatalogHostingDefaults,
  resolveCatalogItemCategory,
  type CatalogFilterTab,
} from '../hosted-mcp-api.js'
import { normalizeMcpUrlKey } from '../oauth-setup-links.js'
import { Button, EmptyState, Input, Tag } from '../ui/index.js'
import { BrandIcon } from './BrandIcon.js'

export {
  CATALOG_FILTER_TABS,
  filterStarterCatalog,
  resolveCatalogHostingDefaults,
  resolveCatalogItemCategory,
  type CatalogFilterTab,
}

export interface McpStarterCatalogGridProps {
  /** Names of the MCP servers this workspace already has. */
  existingSlugs: ReadonlySet<string>
  busySlug: string | null
  onAdd: (item: StarterCatalogItem) => void
  /** Live hub-hosted worker states keyed by MCP server slug. */
  hostedStatuses?: ReadonlyMap<string, HostedMcpServerStatus>
  /** Normalized URLs of Remote MCP OAuth connectors already connected by the caller. */
  connectedOAuthUrls?: ReadonlySet<string>
  /** Normalized URLs of Remote MCP OAuth connectors registered for the org (signed-out or connected). */
  registeredOAuthUrls?: ReadonlySet<string>
  /** Optional 1-click OAuth 2.1 DCR handler for cloud OAuth presets. */
  onConnectOAuthDcr?: (item: StarterCatalogItem) => void
}

function formatShortTarget(item: StarterCatalogItem): string {
  if (item.mcp.type === 'remote') {
    try {
      const parsed = new URL(item.mcp.url)
      return parsed.host + (parsed.pathname === '/' ? '' : parsed.pathname)
    } catch {
      return item.mcp.url
    }
  }
  return [item.mcp.command, ...item.mcp.args].join(' ')
}

/** Ready-made MCP servers an admin can add with one click, grouped by hosting model. */
export function McpStarterCatalogGrid({
  existingSlugs,
  busySlug,
  onAdd,
  hostedStatuses,
  connectedOAuthUrls,
  registeredOAuthUrls,
  onConnectOAuthDcr,
}: McpStarterCatalogGridProps) {
  const [filter, setFilter] = useState<CatalogFilterTab>('all')
  const [query, setQuery] = useState('')

  const categoryCounts = useMemo(() => {
    const counts: Record<CatalogFilterTab, number> = {
      all: STARTER_MCP_CATALOG.length,
      cloud_oauth: 0,
      hub_hosted: 0,
      local_device: 0,
    }
    for (const item of STARTER_MCP_CATALOG) {
      counts[resolveCatalogItemCategory(item)] += 1
    }
    return counts
  }, [])

  const filteredItems = useMemo(
    () => filterStarterCatalog(STARTER_MCP_CATALOG, filter, query),
    [filter, query],
  )

  return (
    <div className="plugin-catalog-wrap">
      <div className="plugin-catalog-toolbar">
        <div
          className="plugin-filter-pills"
          role="group"
          aria-label="Filter starter plugins by hosting type"
        >
          {CATALOG_FILTER_TABS.map((tab) => {
            const active = filter === tab.id
            return (
              <button
                key={tab.id}
                type="button"
                aria-pressed={active}
                className={[
                  'plugin-filter-pill',
                  active ? 'plugin-filter-pill-active' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                onClick={() => setFilter(tab.id)}
              >
                <span>{tab.label}</span>
                <span className="plugin-filter-count">{categoryCounts[tab.id]}</span>
              </button>
            )
          })}
        </div>

        <div className="plugin-catalog-search">
          <Input
            type="search"
            aria-label="Search starter plugins"
            placeholder="Search plugins…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
      </div>

      {filteredItems.length === 0 ? (
        <EmptyState
          title="No matching starter plugins"
          description={`Nothing in this category matches "${query.trim()}".`}
          action={
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setFilter('all')
                setQuery('')
              }}
            >
              Show all plugins
            </Button>
          }
        />
      ) : (
        <div className="mcp-catalog-grid">
          {filteredItems.map((item) => {
            const { mcp } = item
            const category = resolveCatalogItemCategory(item)
            const defaults = resolveCatalogHostingDefaults(item)
            const isHubHostedLocal = defaults.hostingMode === 'hub'
            const normalizedUrl = mcp.type === 'remote' ? normalizeMcpUrlKey(mcp.url) : ''
            const isOAuthConnected = Boolean(
              normalizedUrl && connectedOAuthUrls?.has(normalizedUrl),
            )
            const isOAuthRegistered = Boolean(
              normalizedUrl && registeredOAuthUrls?.has(normalizedUrl),
            )
            const isAddedMcp = existingSlugs.has(mcp.slug)
            const hostedStatus = hostedStatuses?.get(mcp.slug)
            const needsKey = Boolean(mcp.userConfig?.some((field) => field.required))
            const isBusy = busySlug === mcp.slug

            let liveStatusBadge: ReactNode = null
            if (hostedStatus?.state === 'running') {
              liveStatusBadge = (
                <Tag tone="ok">
                  Running · {hostedStatus.toolCount}{' '}
                  {hostedStatus.toolCount === 1 ? 'tool' : 'tools'}
                </Tag>
              )
            } else if (hostedStatus?.state === 'error') {
              liveStatusBadge = <Tag tone="danger">Hub error</Tag>
            } else if (isOAuthConnected) {
              liveStatusBadge = <Tag tone="ok">Connected</Tag>
            } else if (isAddedMcp) {
              liveStatusBadge = <Tag tone="ok">Added</Tag>
            }

            let hostingBadge: ReactNode
            if (item.supportsOAuthDcr) {
              hostingBadge = <Tag tone="accent">1-click OAuth</Tag>
            } else if (isHubHostedLocal) {
              hostingBadge = <Tag tone="accent">Runs on Hub · works on phone</Tag>
            } else if (category === 'local_device') {
              hostingBadge = <Tag tone="neutral">Local device</Tag>
            } else {
              hostingBadge = <Tag tone="neutral">Cloud · works on phone</Tag>
            }

            const useOAuthConnect = Boolean(item.supportsOAuthDcr && onConnectOAuthDcr)

            return (
              <article key={item.id} className="mcp-catalog-card">
                <div className="mcp-catalog-card-body">
                  <div className="brand-card-header">
                    <BrandIcon name={item.id} fallback="mcp" size={18} framed />
                    <div className="plugin-catalog-card-title">
                      <strong>{item.name}</strong>
                    </div>
                  </div>

                  <p className="mcp-catalog-card-desc">{item.description}</p>

                  <div className="plugin-catalog-card-tags">
                    {hostingBadge}
                    {needsKey && !isAddedMcp && !isOAuthConnected ? (
                      <Tag tone="warn">Needs a key</Tag>
                    ) : null}
                  </div>
                </div>

                <div className="mcp-catalog-card-footer">
                  <span className="plugin-catalog-card-target" title={formatShortTarget(item)}>
                    {formatShortTarget(item)}
                  </span>

                  {isOAuthConnected || isAddedMcp ? (
                    liveStatusBadge
                  ) : useOAuthConnect ? (
                    <Button
                      variant="primary"
                      size="sm"
                      aria-label={
                        isOAuthRegistered
                          ? `Sign in to ${item.name}`
                          : `Connect ${item.name} with OAuth`
                      }
                      disabled={busySlug !== null}
                      onClick={() => onConnectOAuthDcr?.(item)}
                    >
                      {isBusy
                        ? 'Connecting…'
                        : isOAuthRegistered
                          ? 'Sign in'
                          : 'Connect'}
                    </Button>
                  ) : (
                    <Button
                      variant={isHubHostedLocal ? 'primary' : 'secondary'}
                      size="sm"
                      aria-label={
                        isHubHostedLocal
                          ? `Add and self-host ${item.name} on Hub`
                          : `Add ${item.name}`
                      }
                      disabled={busySlug !== null}
                      onClick={() => onAdd(item)}
                    >
                      {isBusy
                        ? 'Adding…'
                        : isHubHostedLocal
                          ? 'Add & self-host on Hub'
                          : 'Add'}
                    </Button>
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
