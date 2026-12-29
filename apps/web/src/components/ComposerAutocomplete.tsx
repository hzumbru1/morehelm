import type { AtMentionItem, SlashCompletionItem } from '@morehelm/shared'
import { resolveAtMentionVisual, resolveSlashIcon } from '../ux-wave2.js'
import { BrandIcon } from './BrandIcon.js'
import { Icon } from '../ui/index.js'

export interface SlashAutocompleteProps {
  items: readonly SlashCompletionItem[]
  activeIndex: number
  onSelect: (item: SlashCompletionItem) => void
}

export function SlashAutocompleteMenu({
  items,
  activeIndex,
  onSelect,
}: SlashAutocompleteProps) {
  const clamped = Math.min(activeIndex, Math.max(0, items.length - 1))
  return (
    <ul
      className="slash-menu"
      role="listbox"
      aria-label="Slash commands, prompts, skills, and plugins"
    >
      {items.map((item, index) => (
        <li key={item.key}>
          <button
            type="button"
            role="option"
            aria-selected={index === clamped}
            className={index === clamped ? 'slash-item active' : 'slash-item'}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onSelect(item)}
          >
            <span className="slash-item-icon" aria-hidden="true">
              <Icon name={resolveSlashIcon(item)} size={14} />
            </span>
            <span className="slash-name">/{item.trigger}</span>
            {item.description ? (
              <span className="muted small slash-desc">{item.description}</span>
            ) : null}
            <span className="slash-scope">{item.badge}</span>
          </button>
        </li>
      ))}
    </ul>
  )
}

export interface AtAutocompleteProps {
  items: readonly AtMentionItem[]
  activeIndex: number
  onSelect: (item: AtMentionItem) => void
}

export function AtAutocompleteMenu({
  items,
  activeIndex,
  onSelect,
}: AtAutocompleteProps) {
  const clamped = Math.min(activeIndex, Math.max(0, items.length - 1))
  return (
    <ul
      className="slash-menu"
      role="listbox"
      aria-label="Mention apps, MCP servers, skills, and plugins"
    >
      {items.map((item, index) => {
        const visual = resolveAtMentionVisual(item)
        return (
          <li key={item.key}>
            <button
              type="button"
              role="option"
              aria-selected={index === clamped}
              className={index === clamped ? 'slash-item active' : 'slash-item'}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onSelect(item)}
            >
              <span className="slash-item-icon" aria-hidden="true">
                {visual.kind === 'brand' ? (
                  <BrandIcon name={visual.name} fallback={item.kind === 'mcp' ? 'mcp' : 'app'} size={14} />
                ) : (
                  <Icon name={visual.name} size={14} />
                )}
              </span>
              <span className="slash-name">@{item.slug}</span>
              <span className="muted small slash-desc">{item.label}</span>
              <span className="slash-scope">{item.badge}</span>
            </button>
          </li>
        )
      })}
    </ul>
  )
}
