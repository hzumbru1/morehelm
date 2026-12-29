import { BRAND_ICON_KEYS, resolveBrandIconKey, type BrandIconKey } from '../brand-icons.js'

export { BRAND_ICON_KEYS, resolveBrandIconKey, type BrandIconKey }

export interface BrandIconProps {
  /** Brand key or raw connector/provider/MCP id or label (resolved offline). */
  name: string
  /** Fallback icon key when `name` does not match a known brand. */
  fallback?: BrandIconKey
  /** Icon width and height in pixels (default 18). */
  size?: number
  /** Render inside a sharp 0px framed tile container. */
  framed?: boolean
  /** Optional extra class name(s). */
  className?: string
}

const OPENAI_ROTATIONS = [0, 60, 120, 180, 240, 300] as const

type ExtraRemoteMcpIconKey = 'figma' | 'atlassian' | 'sentry' | 'stripe'

function resolveExtraRemoteMcpIconKey(name: string): ExtraRemoteMcpIconKey | null {
  const raw = name.trim().toLowerCase()
  if (!raw) return null
  if (raw.includes('figma')) return 'figma'
  if (raw.includes('atlassian') || raw.includes('jira') || raw.includes('confluence')) {
    return 'atlassian'
  }
  if (raw.includes('sentry')) return 'sentry'
  if (raw.includes('stripe')) return 'stripe'
  return null
}

function renderExtraRemoteMcpGlyph(icon: ExtraRemoteMcpIconKey) {
  switch (icon) {
    case 'figma':
      return (
        <g fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <path d="M9.5 3.5h3a2.75 2.75 0 0 1 0 5.5h-3a2.75 2.75 0 0 1 0-5.5z" />
          <path d="M9.5 9h3v5.5h-3a2.75 2.75 0 0 1 0-5.5z" />
          <path d="M9.5 14.5h3v3a2.75 2.75 0 1 1-3-3z" />
          <circle cx="15.25" cy="11.75" r="2.75" />
          <path d="M12.5 3.5h2.75a2.75 2.75 0 0 1 0 5.5H12.5" />
        </g>
      )
    case 'atlassian':
      return (
        <>
          <path
            fill="currentColor"
            d="M8.9 11.4c-.4-.5-1-.4-1.3.2L3.5 19.6c-.2.5.1 1 .7 1h5.6c.4 0 .8-.2.9-.6 1.2-2.6.5-6.4-1.8-8.6z"
          />
          <path
            fill="currentColor"
            d="M12.3 3.7c-1.5 2.4-1.6 5.5-.4 8.5l3.5 7.8c.2.4.5.6.9.6h4.2c.6 0 .9-.6.7-1.1L13.6 3.7c-.3-.6-1-.6-1.3 0z"
          />
        </>
      )
    case 'sentry':
      return (
        <g fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 4.2 20 18.8h-4.4a6.4 6.4 0 0 0-3.6-5.7" />
          <path d="M12 4.2 8.2 11a8.8 8.8 0 0 1 5.2 7.8h-2.8a6 6 0 0 0-3.8-5.5L4 18.8h4.2" />
        </g>
      )
    case 'stripe':
      return (
        <g fill="currentColor">
          <path d="M5 7.2 19 4.2v3.6L5 10.8z" />
          <path d="M5 13.2 19 10.2v3.6L5 16.8z" />
          <path d="M5 18.4 14.5 16.4v3.4L5 21.8z" />
        </g>
      )
  }
}

function renderBrandGlyph(icon: BrandIconKey) {
  switch (icon) {
    case 'microsoft365':
      return (
        <>
          <rect x="3" y="3" width="8" height="8" fill="currentColor" />
          <rect x="13" y="3" width="8" height="8" fill="currentColor" />
          <rect x="3" y="13" width="8" height="8" fill="currentColor" />
          <rect x="13" y="13" width="8" height="8" fill="currentColor" />
        </>
      )
    case 'google':
      return (
        <>
          <path
            fill="currentColor"
            d="M21.35 12.23c0-.72-.06-1.41-.18-2.08H12v3.94h5.26a4.5 4.5 0 0 1-1.95 2.95v2.45h3.16c1.85-1.7 2.88-4.21 2.88-7.26z"
          />
          <path
            fill="currentColor"
            d="M12 21.75c2.63 0 4.84-.87 6.46-2.36l-3.16-2.45c-.87.59-1.99.94-3.3.94-2.54 0-4.69-1.71-5.46-4.01H3.28v2.52A9.75 9.75 0 0 0 12 21.75z"
          />
          <path
            fill="currentColor"
            d="M6.54 13.87a5.85 5.85 0 0 1 0-3.74V7.61H3.28a9.75 9.75 0 0 0 0 8.78l3.26-2.52z"
          />
          <path
            fill="currentColor"
            d="M12 6.12c1.43 0 2.72.49 3.73 1.46l2.8-2.8C16.83 3.2 14.63 2.25 12 2.25A9.75 9.75 0 0 0 3.28 7.61l3.26 2.52C7.31 7.83 9.46 6.12 12 6.12z"
          />
        </>
      )
    case 'github':
      return (
        <path
          fill="currentColor"
          d="M12 2.25a9.75 9.75 0 0 0-3.08 19c.49.09.67-.21.67-.47v-1.66c-2.72.59-3.29-1.31-3.29-1.31-.45-1.13-1.09-1.43-1.09-1.43-.89-.61.07-.6.07-.6.98.07 1.5 1.01 1.5 1.01.87 1.5 2.29 1.07 2.85.82.09-.63.34-1.07.62-1.31-2.17-.25-4.46-1.09-4.46-4.84 0-1.07.38-1.94 1.01-2.63-.1-.25-.44-1.24.1-2.59 0 0 .82-.26 2.69 1a9.4 9.4 0 0 1 4.9 0c1.87-1.26 2.69-1 2.69-1 .54 1.35.2 2.34.1 2.59.63.69 1.01 1.56 1.01 2.63 0 3.76-2.29 4.59-4.48 4.83.35.3.67.9.67 1.82v2.7c0 .26.18.57.68.47A9.75 9.75 0 0 0 12 2.25z"
        />
      )
    case 'slack':
      return (
        <>
          <rect x="8.8" y="3" width="2.4" height="7.5" rx="1.2" fill="currentColor" />
          <circle cx="5.5" cy="9.3" r="1.3" fill="currentColor" />
          <rect x="13.5" y="8.8" width="7.5" height="2.4" rx="1.2" fill="currentColor" />
          <circle cx="14.7" cy="5.5" r="1.3" fill="currentColor" />
          <rect x="12.8" y="13.5" width="2.4" height="7.5" rx="1.2" fill="currentColor" />
          <circle cx="18.5" cy="14.7" r="1.3" fill="currentColor" />
          <rect x="3" y="12.8" width="7.5" height="2.4" rx="1.2" fill="currentColor" />
          <circle cx="9.3" cy="18.5" r="1.3" fill="currentColor" />
        </>
      )
    case 'notion':
      return (
        <>
          <rect
            x="3.5"
            y="3.5"
            width="17"
            height="17"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.9"
          />
          <path
            d="M8.6 16.5V7.6l6.8 8.9V7.6"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="square"
            strokeLinejoin="bevel"
          />
          <path
            d="M7.2 7.6h2.6M14.2 7.6h2.6M7.2 16.5h2.6"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="square"
          />
        </>
      )
    case 'linear':
      return (
        <>
          <path d="M5.64 5.64A9 9 0 0 1 18.36 18.36Z" fill="currentColor" />
          <path
            d="M4.05 9.05 14.95 19.95M3.55 12.35 11.65 20.45M4.55 16.15 7.85 19.45"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
          />
        </>
      )
    case 'activepieces':
      return (
        <>
          <rect
            x="3.5"
            y="3.5"
            width="7.5"
            height="7.5"
            fill="currentColor"
          />
          <rect
            x="13"
            y="13"
            width="7.5"
            height="7.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.9"
          />
          <path
            d="M11 7.2h5.8V13M13 16.8H7.2V11"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      )
    case 'unsloth':
      return (
        <>
          <path
            d="M12 3.5c-5 0-8.5 3.4-8.5 8.2 0 4.9 3.7 8.8 8.5 8.8s8.5-3.9 8.5-8.8c0-4.8-3.5-8.2-8.5-8.2z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.9"
          />
          <path
            d="M6.3 10.6c1.2-.9 2.9-.7 3.6.5.6 1 .2 2.4-1 2.9-1.2.5-2.6.1-3.1-1-.4-.8-.2-1.8.5-2.4z"
            fill="currentColor"
          />
          <path
            d="M17.7 10.6c-1.2-.9-2.9-.7-3.6.5-.6 1-.2 2.4 1 2.9 1.2.5 2.6.1 3.1-1 .4-.8.2-1.8-.5-2.4z"
            fill="currentColor"
          />
          <ellipse cx="12" cy="14.2" rx="1.35" ry="0.95" fill="currentColor" />
          <path
            d="M10.2 16.6c.6.6 3 .6 3.6 0M9.4 6.8c.8-.5 1.7-.7 2.6-.7s1.8.2 2.6.7"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinecap="round"
          />
        </>
      )
    case 'claude':
      return (
        <>
          <path
            d="M12 3v18M6.7 4.7l10.6 14.6M3.4 9.2l17.2 5.6M3.4 14.8l17.2-5.6M6.7 19.3L17.3 4.7"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.95"
            strokeLinecap="round"
          />
          <circle cx="12" cy="12" r="2.2" fill="currentColor" />
        </>
      )
    case 'openai':
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          {OPENAI_ROTATIONS.map((deg) => (
            <path
              key={deg}
              d="M9.23 13.6V6.4a3.4 3.4 0 0 1 6.23.4"
              transform={deg === 0 ? undefined : `rotate(${deg} 12 12)`}
            />
          ))}
        </g>
      )
    case 'gemini':
      return (
        <path
          fill="currentColor"
          d="M12 2.5C12 8.1 15.9 12 21.5 12 15.9 12 12 15.9 12 21.5 12 15.9 8.1 12 2.5 12 8.1 12 12 8.1 12 2.5z"
        />
      )
    case 'ollama':
      return (
        <>
          <path
            d="M7.5 10.5V5.2a1.7 1.7 0 0 1 3.3-.4L11.3 8h1.4l.5-3.2a1.7 1.7 0 0 1 3.3.4v5.3c1.2 1 2 2.5 2 4.3 0 3.2-2.7 5.7-6.5 5.7S5.5 18 5.5 14.8c0-1.8.8-3.3 2-4.3z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
          <circle cx="9.5" cy="13.8" r="1.15" fill="currentColor" />
          <circle cx="14.5" cy="13.8" r="1.15" fill="currentColor" />
          <path
            d="M11 16.5l1 .9 1-.9"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      )
    case 'lmstudio':
      return (
        <>
          <rect
            x="3"
            y="4"
            width="18"
            height="16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
          />
          <path
            d="M6.4 8.5v7h3.4M12 15.5v-7l2.5 3.6 2.5-3.6v7"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="square"
            strokeLinejoin="miter"
          />
        </>
      )
    case 'vllm':
      return (
        <>
          <path
            d="M4.2 6.5 9.8 17.5 15.4 6.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M15.8 9h4.2M14.4 13h5.6M13 17h7"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        </>
      )
    case 'opencode':
      return (
        <>
          <rect
            x="3.5"
            y="3.5"
            width="17"
            height="17"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          />
          <rect x="8.5" y="8.5" width="7" height="7" fill="currentColor" />
        </>
      )
    case 'openrouter':
      return (
        <>
          <circle cx="5.2" cy="12" r="2" fill="currentColor" />
          <path
            d="M7.2 12h3.4l3.9-5h4.5M10.6 12l3.9 5h4.5M17.2 5l2.3 2-2.3 2M17.2 15l2.3 2-2.3 2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      )
    case 'model':
      return (
        <>
          <rect
            x="7"
            y="7"
            width="10"
            height="10"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
          />
          <rect x="10.4" y="10.4" width="3.2" height="3.2" fill="currentColor" />
          <path
            d="M9.5 3.5V7M14.5 3.5V7M9.5 17v3.5M14.5 17v3.5M3.5 9.5H7M3.5 14.5H7M17 9.5h3.5M17 14.5h3.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
          />
        </>
      )
    case 'mcp':
      return (
        <>
          <circle cx="6.2" cy="12" r="2.4" fill="none" stroke="currentColor" strokeWidth="1.8" />
          <circle cx="17.8" cy="6.8" r="2.2" fill="none" stroke="currentColor" strokeWidth="1.8" />
          <circle cx="17.8" cy="17.2" r="2.2" fill="none" stroke="currentColor" strokeWidth="1.8" />
          <path
            d="M8.5 11l7.1-3.2M8.5 13l7.1 3.2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        </>
      )
    case 'browser':
      return (
        <>
          <rect
            x="3"
            y="4"
            width="18"
            height="16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
          />
          <path d="M3 8.5h18" fill="none" stroke="currentColor" strokeWidth="1.6" />
          <circle cx="12" cy="14.2" r="3.4" fill="none" stroke="currentColor" strokeWidth="1.6" />
          <path d="M8.6 14.2h6.8" fill="none" stroke="currentColor" strokeWidth="1.4" />
        </>
      )
    case 'filesystem':
      return (
        <path
          d="M3.5 6.5h6l2 2h9v9.5h-17z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinejoin="miter"
        />
      )
    case 'search':
      return (
        <>
          <circle cx="10.8" cy="10.8" r="6.2" fill="none" stroke="currentColor" strokeWidth="1.9" />
          <path
            d="M15.5 15.5l4.7 4.7"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          />
        </>
      )
    case 'database':
      return (
        <>
          <ellipse cx="12" cy="6.2" rx="7.2" ry="2.7" fill="none" stroke="currentColor" strokeWidth="1.8" />
          <path
            d="M4.8 6.2v11.6c0 1.5 3.2 2.7 7.2 2.7s7.2-1.2 7.2-2.7V6.2M4.8 12c0 1.5 3.2 2.7 7.2 2.7s7.2-1.2 7.2-2.7"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
          />
        </>
      )
    case 'terminal':
      return (
        <>
          <rect
            x="3"
            y="4.5"
            width="18"
            height="15"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
          />
          <path
            d="M7.4 9.8l3.1 2.4-3.1 2.4M12.5 14.8h4.2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      )
    case 'app':
      return (
        <>
          <rect x="3.5" y="3.5" width="7" height="7" fill="none" stroke="currentColor" strokeWidth="1.8" />
          <rect x="13.5" y="3.5" width="7" height="7" fill="none" stroke="currentColor" strokeWidth="1.8" />
          <rect x="3.5" y="13.5" width="7" height="7" fill="none" stroke="currentColor" strokeWidth="1.8" />
          <path
            d="M17 13.5v7M13.5 17h7"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        </>
      )
  }
}

/**
 * Crisp 100% offline monochrome inline-SVG icon for apps, OAuth connectors,
 * AI providers, local model servers, and starter MCP tools.
 */
export function BrandIcon({
  name,
  fallback = 'app',
  size = 18,
  framed = false,
  className,
}: BrandIconProps) {
  const extraKey = resolveExtraRemoteMcpIconKey(name)
  const key = resolveBrandIconKey(name, fallback)
  const svg = (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      className={framed ? 'brand-icon-svg' : ['brand-icon-svg', className].filter(Boolean).join(' ')}
      aria-hidden="true"
      focusable="false"
    >
      {extraKey ? renderExtraRemoteMcpGlyph(extraKey) : renderBrandGlyph(key)}
    </svg>
  )

  if (!framed) return svg

  return (
    <span
      className={['brand-icon-tile', className].filter(Boolean).join(' ')}
      aria-hidden="true"
    >
      {svg}
    </span>
  )
}
