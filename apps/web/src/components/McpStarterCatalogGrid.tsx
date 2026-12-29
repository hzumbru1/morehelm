import type { StarterCatalogItem } from '@morehelm/shared'
import { STARTER_MCP_CATALOG } from '@morehelm/shared'
import { Button, Tag } from '../ui/index.js'
import { BrandIcon } from './BrandIcon.js'

interface McpStarterCatalogGridProps {
  /** Names of the servers this workspace already has. */
  existingSlugs: ReadonlySet<string>
  busySlug: string | null
  onAdd: (item: StarterCatalogItem) => void
}

/** Ready-made MCP servers an admin can add with one click. */
export function McpStarterCatalogGrid({ existingSlugs, busySlug, onAdd }: McpStarterCatalogGridProps) {
  return (
    <div className="mcp-catalog-grid">
      {STARTER_MCP_CATALOG.map(({ mcp, ...item }) => (
        <article key={item.id} className="mcp-catalog-card">
          <div className="mcp-catalog-card-body">
            <div className="brand-card-header">
              <BrandIcon name={item.id} fallback="mcp" size={18} framed />
              <div className="settings-item-title-row">
                <strong>{item.name}</strong>
                {mcp.userConfig?.some((field) => field.required) ? <Tag tone="accent">Needs a key</Tag> : null}
              </div>
            </div>
            <p className="mcp-catalog-card-desc">{item.description}</p>
            <code className="mcp-catalog-card-cmd settings-break-all">
              {mcp.type === 'remote' ? mcp.url : [mcp.command, ...mcp.args].join(' ')}
            </code>
          </div>
          <div className="mcp-catalog-card-footer">
            <span className="muted small">
              {mcp.type === 'remote' ? 'Runs on the internet' : "Runs on each person's computer"}
            </span>
            {existingSlugs.has(mcp.slug) ? (
              <Tag tone="ok">Added</Tag>
            ) : (
              <Button
                variant="secondary"
                size="sm"
                aria-label={`Add ${item.name}`}
                disabled={busySlug !== null}
                onClick={() => onAdd({ ...item, mcp })}
              >
                {busySlug === mcp.slug ? 'Adding…' : 'Add'}
              </Button>
            )}
          </div>
        </article>
      ))}
    </div>
  )
}
