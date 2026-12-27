/**
 * Adding skills and plugins from a GitHub link or from a chat reply: the
 * `SKILL.md` header reader and the preview both sides agree on.
 */
import type { ParsedMcpImportEntry } from './mcp-import.js'

export interface ParsedSkill {
  slug: string
  name: string
  description: string
  content: string
}

/** Lowercase letters, digits and dashes, as every skill, plugin and server name needs. */
export function toSlug(raw: string): string {
  return raw
    // The dash trimming below is slow on a very long run of dashes.
    .slice(0, 500)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}

/** One header value: plain, quoted, or a YAML block (`>` or `|`) over several lines. */
function headerValue(header: string, key: string): string {
  const match = new RegExp(`^${key}:[ \\t]*(.*(?:\\n[ \\t]+.*)*)`, 'm').exec(header)
  return (match?.[1] ?? '')
    .replace(/^[>|][+-]?(?=\n)/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(["'])(.*)\1$/, '$2')
}

/** Read a `SKILL.md`. `fileName` names the skill when its header does not. */
export function parseSkillMarkdown(fileName: string, raw: string): ParsedSkill {
  const header = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)?.[1]?.replace(/\r/g, '') ?? ''
  const headerName = headerValue(header, 'name')
  const baseName = fileName.replace(/\.(md|markdown|txt)$/i, '')
  const name = headerName || /^#[ \t]+(\S.*)$/m.exec(raw)?.[1]?.trim() || baseName
  return {
    slug: toSlug(headerName || (baseName.toLowerCase() === 'skill' ? name : baseName)) || 'org-skill',
    name: name.slice(0, 120),
    description: headerValue(header, 'description').slice(0, 500),
    content: raw,
  }
}

/** `same`: the workspace has exactly this. `changed`: it has something else under this name. */
export type OrgImportState = 'new' | 'same' | 'changed'

export interface OrgImportSkill extends ParsedSkill {
  state: OrgImportState
  /** Holds characters a person cannot see but an agent reads. */
  hiddenText: boolean
}

export interface OrgImportPlugin {
  slug: string
  name: string
  description: string
  version: string
  state: OrgImportState
}

export interface OrgImportMcpServer extends ParsedMcpImportEntry {
  slug: string
  /** The workspace already has a server with this name; it is left alone. */
  exists: boolean
}

export interface OrgImportContentPreview {
  kind: 'content'
  /** Null for a skill written in a chat. `link` carries the commit, so Add saves what was shown. */
  source: {
    link: string
    repo: string
    commit: string
    /** The link names a commit or proposed change, which may be by someone outside the repository. */
    anyAuthor: boolean
  } | null
  skills: OrgImportSkill[]
  plugin: OrgImportPlugin | null
  mcpServers: OrgImportMcpServer[]
  /** Parts that are not added, grouped by what they are. */
  notTaken: Array<{ label: string; items: string[]; total: number }>
  /** `skill:<name>` and `plugin:<name>` that Add would replace; sent back to confirm it. */
  replaces: string[]
  upToDate: boolean
}

export type OrgImportPreview =
  | OrgImportContentPreview
  | {
      kind: 'choose'
      name: string
      /** `link` previews one plugin; `elsewhere` names the other repository it lives in. */
      plugins: Array<{ name: string; description: string; link?: string; elsewhere?: string }>
    }
  | { kind: 'mcpb'; filename: string; archiveBase64: string }

export interface OrgImportResult {
  skills: string[]
  plugin: string | null
  /** Servers the workspace still lacks. The web app adds these, turned off. */
  newMcpServers: string[]
}

/** What "Make one with AI" puts in a new chat. Four backticks, so the skill can hold code blocks. */
export const MAKE_SKILL_PROMPT = `Help me make a new skill: instructions an AI agent can follow again and again.

First ask me what the skill should do and when it should be used. Ask about anything that is not clear.

When you know enough, answer with the complete SKILL.md in one fenced block. Open the block with four backticks and the word skill, and close it with four backticks, like this:

\`\`\`\`skill
---
name: short-name-with-dashes
description: One sentence on what it does and when to use it.
---

# Title

The steps to follow, one by one.
\`\`\`\`

Do not save any files. I will check the skill and add it myself.`
