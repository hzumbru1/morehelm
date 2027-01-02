/**
 * Turns the steps of a reply into short lines such as "Read 2 files", and
 * their details into plain text. Kept free of React so it can be unit tested.
 *
 * Tool names and arguments come from the agent, so everything here is a best
 * guess from known shapes: anything unknown keeps the name the agent gave it.
 */
import type { MessagePart, MessageTextPart, MessageThinkingPart, MessageToolPart } from '@morehelm/shared'
import { computeUnifiedDiff, editTargetPath } from './components/DiffView.js'
import { formatThinkingStepLabel } from './ux-wave2.js'

type StepKind = 'read' | 'search' | 'list' | 'fetch' | 'web' | 'edit' | 'write' | 'run' | 'plan' | 'other'

const KIND_BY_NAME: Record<string, StepKind> = {
  read: 'read',
  read_file: 'read',
  view: 'read',
  grep: 'search',
  search: 'search',
  glob: 'search',
  find: 'search',
  list: 'list',
  ls: 'list',
  webfetch: 'fetch',
  fetch: 'fetch',
  websearch: 'web',
  web_search: 'web',
  edit: 'edit',
  patch: 'edit',
  apply_patch: 'edit',
  write: 'write',
  write_file: 'write',
  bash: 'run',
  shell: 'run',
  todowrite: 'plan',
  todoread: 'plan',
}

/** Finished, in progress, and neither (failed, refused, stopped). */
const VERBS: Record<StepKind, readonly [string, string, string]> = {
  read: ['Read', 'Reading', 'Read'],
  search: ['Searched for', 'Searching for', 'Search for'],
  list: ['Listed', 'Listing', 'List'],
  fetch: ['Opened', 'Opening', 'Open'],
  web: ['Searched the web for', 'Searching the web for', 'Search the web for'],
  edit: ['Edited', 'Editing', 'Edit'],
  write: ['Wrote', 'Writing', 'Write'],
  run: ['Ran', 'Running', 'Run'],
  plan: ['Updated', 'Updating', 'Update'],
  other: ['Used', 'Using', 'Use'],
}

const DONE = 0
const ACTIVE = 1
const NOT_DONE = 2
type Tense = typeof DONE | typeof ACTIVE | typeof NOT_DONE

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function textArg(args: unknown, ...keys: string[]): string | null {
  if (!isRecord(args)) return null
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return null
}

function clip(text: string, max = 80): string {
  const line = text.trim().split('\n')[0] ?? ''
  return line.length > max || line.length < text.trim().length ? `${line.slice(0, max).trimEnd()}…` : line
}

function baseName(path: string): string {
  return path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path
}

/** The hub's stand-ins for a long tool list, after whatever prefix the agent gives its server. */
const HUB_SEARCH_TOOLS = 'morehelm_search_tools'
const HUB_CALL_TOOL = 'morehelm_call_tool'

function toolName(tool: MessageToolPart): string {
  // A desktop step's title can quote what was typed, so prefer its plain name.
  if (tool.ownerOnly) return tool.ownerOnly
  const inner = tool.name.endsWith(HUB_CALL_TOOL) ? textArg(tool.args, 'name') : null
  return inner ? tool.name.slice(0, -HUB_CALL_TOOL.length) + inner : tool.name
}

/** The text of a patch in OpenCode's format, or null for other calls. */
export function patchTextOf(tool: MessageToolPart): string | null {
  return textArg(tool.args, 'patchText')
}

/** The files a step names. */
function stepFiles(tool: MessageToolPart): string[] {
  const patch = patchTextOf(tool)
  if (patch) return [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((match) => match[1]!.trim())
  const path = editTargetPath(tool.args)
  return path ? [path] : []
}

/** The one thing a step acted on, or null when its arguments do not say. */
function stepTarget(kind: StepKind, tool: MessageToolPart): string | null {
  switch (kind) {
    case 'read':
    case 'edit':
    case 'write': {
      const files = stepFiles(tool)
      return files.length > 1 ? `${files.length} files` : files[0] ? baseName(files[0]) : null
    }
    case 'search': {
      const query = textArg(tool.args, 'pattern', 'query')
      return query && `“${clip(query, 48)}”`
    }
    case 'web': {
      const query = textArg(tool.args, 'query')
      return query && `“${clip(query, 48)}”`
    }
    case 'list': {
      const path = textArg(tool.args, 'path', 'filePath', 'dir')
      return path ? baseName(path) : 'the folder'
    }
    case 'fetch': {
      const url = textArg(tool.args, 'url')
      return url && clip(url.replace(/^https?:\/\//, ''), 60)
    }
    case 'run': {
      const command = textArg(tool.args, 'command')
      return command && clip(command)
    }
    case 'plan':
      return 'the plan'
    case 'other':
      return clip(toolName(tool))
  }
}

export function stepKind(tool: MessageToolPart): StepKind {
  if (tool.ownerOnly) return 'other'
  const name = tool.name.trim().toLowerCase()
  const kind = name.endsWith(HUB_SEARCH_TOOLS) ? 'search' : (KIND_BY_NAME[name] ?? 'other')
  return stepTarget(kind, tool) === null ? 'other' : kind
}

/** Steps with the same key share a line. */
function groupKey(tool: MessageToolPart): string {
  const kind = stepKind(tool)
  if (kind === 'edit' || kind === 'write') return 'change'
  if (kind === 'run' || kind === 'plan') return kind
  if (kind === 'other') return `other:${toolName(tool)}`
  return 'look'
}

export interface ActivityGroup {
  type: 'activity'
  /** Position of the group's first part, stable while the reply grows. */
  index: number
  steps: (MessageToolPart | MessageThinkingPart)[]
}

export type ActivityItem =
  | ActivityGroup
  | { type: 'text'; index: number; part: MessageTextPart }
  | { type: 'omitted'; index: number; count: number }

/** Split a reply into its text and the lines of activity between it. */
export function groupActivity(parts: readonly MessagePart[]): ActivityItem[] {
  const items: ActivityItem[] = []
  let open: (ActivityGroup & { key: string | null }) | null = null
  parts.forEach((part, index) => {
    if (part.type === 'text') {
      if (part.text.trim() === '') return
      open = null
      items.push({ type: 'text', index, part })
    } else if (part.type === 'omitted') {
      open = null
      items.push({ type: 'omitted', index, count: part.count })
    } else {
      if (part.type === 'thinking' && part.text.trim() === '') return
      // Agents think between most calls, so thinking joins whatever line is open.
      const key = part.type === 'tool' ? groupKey(part) : (open?.key ?? null)
      if (!open || (open.key !== null && open.key !== key)) {
        open = { type: 'activity', index, steps: [], key }
        items.push(open)
      }
      open.key = key
      open.steps.push(part)
    }
  })
  return items
}

function plural(count: number, one: string): string {
  return count === 1 ? `1 ${one}` : `${count} ${one}s`
}

/** "Read a.ts" for one step or file, "Read 3 files" for several. */
function clause(kind: StepKind, tools: readonly MessageToolPart[], tense: Tense): string {
  const verb = VERBS[kind][tense]
  const targets = new Set(tools.map((tool) => stepTarget(kind, tool) ?? ''))
  if (kind === 'read' || kind === 'edit' || kind === 'write') {
    const files = new Set(tools.flatMap(stepFiles))
    return files.size > 1 ? `${verb} ${files.size} files` : `${verb} ${[...targets][0]}`
  }
  if (kind === 'other') {
    const name = [...targets][0]!
    // Agents may send a sentence such as "Read README.md" instead of a name.
    const label = /\s/.test(name) ? name : `${verb} ${name}`
    return tools.length > 1 ? `${label}, ${tools.length} times` : label
  }
  if (kind === 'plan' || targets.size === 1) return `${verb} ${[...targets][0]}`
  if (kind === 'run') return `${verb} ${plural(tools.length, 'command')}`
  if (kind === 'list') return `${verb} ${plural(targets.size, 'folder')}`
  if (kind === 'fetch') return `${verb} ${plural(targets.size, 'page')}`
  return `${verb.replace(/ for$/, '')} ${targets.size} times`
}

function joinClauses(clauses: string[]): string {
  const [first = '', ...rest] = clauses.map((text, i) => (i === 0 ? text : text[0]!.toLowerCase() + text.slice(1)))
  if (rest.length === 0) return first
  return `${[first, ...rest.slice(0, -1)].join(', ')} and ${rest[rest.length - 1]}`
}

export interface LineChanges {
  added: number
  removed: number
}

// Diffing on every streamed chunk would be wasteful, and arguments never change in place.
const changesByArgs = new WeakMap<object, LineChanges | null>()

function stepChanges(tool: MessageToolPart): LineChanges | null {
  if (tool.argsTruncated || !isRecord(tool.args)) return null
  const known = changesByArgs.get(tool.args)
  if (known !== undefined) return known
  let lines: string[] | null = null
  const patch = patchTextOf(tool)
  const before = tool.args.oldString
  const after = tool.args.newString
  if (patch) {
    lines = patch.split('\n').map((line) => line[0] ?? ' ')
  } else if (typeof before === 'string' && typeof after === 'string' && tool.args.replaceAll !== true) {
    lines = computeUnifiedDiff(before, after).flatMap((hunk) => hunk.lines.map((line) => line.type))
  }
  const changes = lines && {
    added: lines.filter((sign) => sign === '+').length,
    removed: lines.filter((sign) => sign === '-').length,
  }
  changesByArgs.set(tool.args, changes)
  return changes
}

/** A command's exit code when it reported one that means failure. */
export function failedExitCode(tool: MessageToolPart): number | null {
  if (stepKind(tool) !== 'run' || !isRecord(tool.result)) return null
  const metadata = isRecord(tool.result.metadata) ? tool.result.metadata : tool.result
  const code = metadata.exit ?? metadata.exitCode
  return typeof code === 'number' && code !== 0 ? code : null
}

/** Test totals from a command's output, or null unless exactly one is clearly there. */
export function testCount(output: string): string | null {
  const text = output.replace(/\u001b\[[0-9;]*m/g, '')
  const totals: { failed: number; passed: number }[] = []
  const add = (failed: string | undefined, passed: string | undefined) =>
    totals.push({ failed: Number(failed ?? 0), passed: Number(passed ?? 0) })
  for (const line of text.split('\n')) {
    // Vitest "Tests  1 failed | 4 passed (5)", Jest "Tests: 1 failed, 4 passed, 5 total",
    // pytest "== 1 failed, 4 passed in 0.12s ==", Cargo "test result: ok. 4 passed; 0 failed".
    if (/^\s*Tests:?\s+\d/.test(line) || /^=+ .*\bin [\d.]+s\b.*=+\s*$/.test(line) || /^test result: /.test(line)) {
      add(line.match(/(\d+) failed/)?.[1], line.match(/(\d+) passed/)?.[1])
    }
  }
  // Node's test runner prints one line per total.
  const nodePass = [...text.matchAll(/^(?:ℹ|#) pass (\d+)$/gm)]
  const nodeFail = [...text.matchAll(/^(?:ℹ|#) fail (\d+)$/gm)]
  if (nodePass.length === 1 && nodeFail.length === 1) add(nodeFail[0]![1], nodePass[0]![1])
  if (totals.length !== 1) return null
  const { failed, passed } = totals[0]!
  return [failed > 0 && `${failed} failed`, passed > 0 && `${passed} passed`].filter(Boolean).join(', ') || null
}

export interface ActivityLine {
  label: string
  changes: LineChanges | null
  /** Outcome worth reading without opening the line. */
  note: string | null
  tone: 'active' | 'failed' | 'plain'
}

/**
 * The line for a group of steps. `live` is set only for the reply being
 * written now: a saved step without a result was stopped before it finished.
 */
export function describeGroup(
  group: Pick<ActivityGroup, 'steps'>,
  live?: 'running' | 'waiting',
  elapsedMs?: number | null,
): ActivityLine {
  const tools = group.steps.filter((step) => step.type === 'tool')
  if (tools.length === 0) {
    const { label, tone } = formatThinkingStepLabel(live, elapsedMs)
    return { label, changes: null, note: null, tone }
  }

  const current = live ? tools.filter((tool) => tool.ok === undefined).at(-1) : undefined
  if (current) {
    const label = clause(stepKind(current), [current], live === 'waiting' ? NOT_DONE : ACTIVE)
    return { label, changes: null, note: live === 'waiting' ? 'waiting for you' : null, tone: 'active' }
  }

  const done = tools.filter((tool) => tool.ok === true)
  const shown = done.length > 0 ? done : tools
  const byKind = new Map<StepKind, MessageToolPart[]>()
  for (const tool of shown) {
    const kind = stepKind(tool)
    byKind.set(kind, [...(byKind.get(kind) ?? []), tool])
  }
  const label = joinClauses(
    [...byKind].map(([kind, some]) => clause(kind, some, done.length > 0 ? DONE : NOT_DONE)),
  )

  const counted = done.map(stepChanges)
  const changes =
    counted.length > 0 && counted.every((change) => change !== null)
      ? {
          added: counted.reduce((sum, change) => sum + change.added, 0),
          removed: counted.reduce((sum, change) => sum + change.removed, 0),
        }
      : null

  const failed = tools.filter((tool) => tool.ok === false || failedExitCode(tool) !== null)
  const stopped = tools.filter((tool) => tool.ok === undefined)
  const notes: string[] = []
  if (tools.length === 1) {
    const code = failedExitCode(tools[0]!)
    if (tools[0]!.ok === false) notes.push('failed')
    else if (tools[0]!.ok === undefined) notes.push('did not finish')
    else if (stepKind(tools[0]!) === 'run') {
      const count = tools[0]!.resultTruncated ? null : testCount(outputText(tools[0]!.result) ?? '')
      if (count) notes.push(count)
      else if (code !== null) notes.push(`exit code ${code}`)
    }
  } else {
    if (failed.length > 0) notes.push(`${failed.length} failed`)
    if (stopped.length > 0) notes.push(`${stopped.length} did not finish`)
  }
  return {
    label,
    changes: changes && changes.added + changes.removed > 0 ? changes : null,
    note: notes.join(', ') || null,
    tone: failed.length > 0 ? 'failed' : 'plain',
  }
}

/** The readable text in a tool result, or null when it holds none. */
export function outputText(result: unknown): string | null {
  if (typeof result === 'string') return result
  if (Array.isArray(result)) {
    const texts = result.map((item) => (isRecord(item) ? outputText(item.content ?? item.text) : null))
    return texts.length > 0 && texts.every((text) => text !== null) ? texts.join('\n') : null
  }
  if (!isRecord(result)) return null
  if (typeof result.output === 'string') return result.output
  if (typeof result.error === 'string') return result.error
  if (typeof result.text === 'string') return result.text
  return Array.isArray(result.content) ? outputText(result.content) : null
}

function humanLabel(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase()
}

const MAX_FIELDS = 60

/** Any other value as labelled lines of text, instead of JSON. */
export function labelledFields(value: unknown): { label: string; value: string }[] {
  const fields: { label: string; value: string }[] = []
  const visit = (item: unknown, path: string[]) => {
    if (fields.length >= MAX_FIELDS || item === null || item === undefined || item === '') return
    if (Array.isArray(item) && item.some((entry) => typeof entry === 'object' && entry !== null)) {
      item.forEach((entry, i) => visit(entry, [...path, String(i + 1)]))
    } else if (isRecord(item)) {
      for (const [key, entry] of Object.entries(item)) visit(entry, [...path, humanLabel(key)])
    } else {
      const label = path.join(', ')
      fields.push({
        label: label ? label[0]!.toUpperCase() + label.slice(1) : 'Value',
        value: Array.isArray(item) ? item.join('\n') : String(item),
      })
    }
  }
  visit(value, [])
  return fields
}
