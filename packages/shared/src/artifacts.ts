/**
 * Artifact detection for chat messages (see docs/artifacts.md).
 *
 * An *artifact* is a self-contained, renderable unit derived from an
 * assistant message: one fenced code block whose language is in
 * {@link ARTIFACT_LANGUAGES}. Detection is a pure function of message
 * text — no server state, no I/O — so the web panel can re-derive the
 * list on every render (including from the in-flight streaming text)
 * and this module can be unit-tested directly.
 *
 * File artifacts (workspace files the agent changed, surfaced through
 * the existing device files / git machinery) reuse the same shape via
 * {@link artifactFromFileContent}; `source` says where an artifact came
 * from.
 */

/** How an artifact is rendered in the panel. */
export type ArtifactKind = 'html' | 'markdown' | 'svg' | 'code' | 'document' | 'sheet' | 'slides' | 'app'

/**
 * The rich kinds: artifacts with a server-side stored form (versioned,
 * editable, exportable, listed in the library — see the "Stored rich
 * artifacts" section of docs/artifacts.md). A `document` is markdown
 * meant to be read as a document, a `sheet` is CSV tabular data,
 * `slides` is markdown split into slides on `---` lines, and `app` is a
 * persistent interactive HTML app rendered in a sandboxed iframe. The
 * other kinds stay derived-only, exactly as before.
 */
export type RichArtifactKind = 'document' | 'sheet' | 'slides' | 'app'

export const RICH_ARTIFACT_KINDS: readonly RichArtifactKind[] = ['document', 'sheet', 'slides', 'app']

export function isRichArtifactKind(value: unknown): value is RichArtifactKind {
  return value === 'document' || value === 'sheet' || value === 'slides' || value === 'app'
}

/** Content cap for a stored rich artifact (characters, per version). */
export const MAX_RICH_ARTIFACT_CONTENT_LENGTH = 1_000_000
/** Title cap for a stored rich artifact. */
export const MAX_RICH_ARTIFACT_TITLE_LENGTH = 200
/** Sheet shape caps, enforced by {@link validateSheetContent}. */
export const MAX_SHEET_ROWS = 10_000
export const MAX_SHEET_COLUMNS = 100

/**
 * Truncate to at most `maxLength` UTF-16 code units — the unit every
 * JavaScript `.length` cap in the hub actually measures — without ever
 * splitting a surrogate pair. A plain `slice` can leave a lone high
 * surrogate at the cut when the boundary falls inside an astral
 * character (most emoji), and Postgres `LENGTH`/`LEFT` count code
 * points instead, so a SQL-side cap and a JS-side cap disagree by up
 * to 2x on emoji-heavy text. Caps that must agree with a `.length`
 * check go through here, in JavaScript, whatever layer applies them.
 */
export function truncateToUtf16Length(value: string, maxLength: number): string {
  if (maxLength <= 0) return ''
  if (value.length <= maxLength) return value
  let out = value.slice(0, maxLength)
  const last = out.charCodeAt(out.length - 1)
  // A trailing high surrogate means the cut split a pair; drop it.
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1)
  return out
}

export interface Artifact {
  /** Stable within a conversation: `<messageId>#artifact-<n>` or `file:<path>`. */
  id: string
  /** Message the artifact was derived from; absent for file artifacts. */
  messageId?: string
  /** Workspace path for file artifacts; absent for message artifacts. */
  filePath?: string
  source: 'message' | 'file'
  /** Normalised fence language (or file extension), e.g. `typescript`. */
  language: string
  kind: ArtifactKind
  /** Human title shown in the panel list. */
  title: string
  /** The artifact body (the fence contents, or the file contents). */
  content: string
}

/**
 * Languages whose fenced blocks become artifacts. Aliases map to a
 * canonical language (`js` → `javascript`). A fenced block with no
 * language, or a language outside this set, is ordinary prose/code in
 * the transcript and never becomes an artifact.
 */
export const ARTIFACT_LANGUAGES: Readonly<Record<string, string>> = {
  html: 'html',
  htm: 'html',
  markdown: 'markdown',
  md: 'markdown',
  document: 'document',
  sheet: 'sheet',
  csv: 'sheet',
  tsv: 'sheet',
  slides: 'slides',
  app: 'app',
  interactive: 'app',
  svg: 'svg',
  xml: 'xml',
  css: 'css',
  javascript: 'javascript',
  js: 'javascript',
  mjs: 'javascript',
  typescript: 'typescript',
  ts: 'typescript',
  jsx: 'jsx',
  tsx: 'tsx',
  json: 'json',
  python: 'python',
  py: 'python',
  bash: 'bash',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  sql: 'sql',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  go: 'go',
  rust: 'rust',
  rs: 'rust',
  java: 'java',
  c: 'c',
  cpp: 'cpp',
  'c++': 'cpp',
  csharp: 'csharp',
  cs: 'csharp',
  ruby: 'ruby',
  rb: 'ruby',
  php: 'php',
  swift: 'swift',
  kotlin: 'kotlin',
  diff: 'diff',
  text: 'text',
  txt: 'text',
}

/** Render kind for a canonical language. */
export function artifactKindForLanguage(language: string): ArtifactKind {
  if (language === 'html') return 'html'
  if (language === 'markdown') return 'markdown'
  if (language === 'document') return 'document'
  if (language === 'sheet') return 'sheet'
  if (language === 'slides') return 'slides'
  if (language === 'app') return 'app'
  if (language === 'svg') return 'svg'
  return 'code'
}

/** Extensions that are never text previews, even as a code fallback. */
const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp', 'pdf', 'zip', 'gz', 'tar',
  'mp3', 'mp4', 'mov', 'wav', 'woff', 'woff2', 'ttf', 'otf', 'exe', 'bin',
  'db', 'sqlite', 'wasm', 'class', 'jar',
])

/** File extension (no dot, lower-case) → canonical language, for file artifacts. */
const FILE_EXTENSION_LANGUAGES: Readonly<Record<string, string>> = {
  ...ARTIFACT_LANGUAGES,
  htm: 'html',
}

/**
 * Map a workspace file path to a renderable language/kind, or null when
 * the file is not text we know how to preview (images, binaries, …).
 * Unknown but plausible extensions preview as plain code under their own
 * name; extensionless files and dotfiles return null.
 */
export function languageForFilePath(path: string): string | null {
  const base = path.split('/').pop() ?? ''
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return null
  const ext = base.slice(dot + 1).toLowerCase()
  if (FILE_EXTENSION_LANGUAGES[ext]) return FILE_EXTENSION_LANGUAGES[ext]
  if (BINARY_EXTENSIONS.has(ext)) return null
  if (/^[a-z0-9]{1,10}$/.test(ext)) return ext
  return null
}

/** Build an artifact from a workspace file's text content. */
export function artifactFromFileContent(path: string, content: string): Artifact | null {
  const language = languageForFilePath(path)
  if (!language) return null
  const base = path.split('/').pop() ?? path
  return {
    id: `file:${path}`,
    filePath: path,
    source: 'file',
    language,
    kind: artifactKindForLanguage(language),
    title: base,
    content,
  }
}

const FENCE_RE = /^(\s{0,3})(`{3,}|~{3,})(.*)$/

/** A fenced-code-block delimiter line, parsed by the stack's one fence rule. */
export interface MarkdownFence {
  /** The marker character: a backtick or a tilde. */
  char: '`' | '~'
  /** The marker run length (at least 3). */
  length: number
  /** The info string after the marker run, trimmed ('' when absent). */
  info: string
}

/**
 * Parse a line as a fenced-code-block delimiter: up to three leading
 * spaces, then a run of at least three backticks or tildes, then the
 * info string. Returns null for any other line. This is the single
 * fence definition the extractor, the slides splitter and the export
 * renderer all share, so the three can never drift apart (the export
 * parser once closed a fence on any ``` / ~~~ line, mangling
 * documents whose code blocks contain fence lines).
 */
export function matchMarkdownFence(line: string): MarkdownFence | null {
  const match = FENCE_RE.exec(line)
  if (!match) return null
  return { char: match[2][0] as '`' | '~', length: match[2].length, info: match[3].trim() }
}

/**
 * Whether a line closes a fence opened with the given marker: same
 * character, at least the opener's length, and no info string.
 */
export function isMarkdownFenceClose(line: string, char: '`' | '~', length: number): boolean {
  const fence = matchMarkdownFence(line)
  return fence !== null && fence.char === char && fence.length >= length && fence.info === ''
}

/**
 * Derive a display title for an artifact.
 *
 * - markdown: first ATX heading, else first non-empty line.
 * - html: `<title>` text, else first `<h1>` text (tags stripped).
 * - svg: inner `<title>` text.
 * - code: first non-empty line.
 * Anything missing/too long falls back to `<Language> <n>` (1-based
 * position within its message). Titles are capped at
 * {@link MAX_RICH_ARTIFACT_TITLE_LENGTH} characters — the same cap the
 * stored-artifact API enforces, so the title an artifact is derived
 * with is exactly the title it is stored under; the panel and library
 * truncate visually.
 */
function firstMarkdownHeading(content: string): string {
  for (const rawLine of content.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    let hashes = 0
    while (hashes < line.length && hashes < 7 && line[hashes] === '#') hashes += 1
    if (hashes >= 1 && hashes <= 6 && hashes < line.length) {
      const ch = line[hashes]
      if (ch === ' ' || ch === '\t') {
        const rest = line.slice(hashes + 1).trim()
        if (rest) return rest
      }
    }
  }
  return ''
}

function extractHtmlTagText(content: string, tagName: string): string | null {
  const lower = content.toLowerCase()
  const openPrefix = `<${tagName}`
  const closeTag = `</${tagName}>`
  let pos = 0
  while (pos < lower.length) {
    const start = lower.indexOf(openPrefix, pos)
    if (start === -1) return null
    const gt = lower.indexOf('>', start + openPrefix.length)
    if (gt === -1) return null
    const nextLt = lower.indexOf('<', gt + 1)
    if (nextLt === -1) return null
    if (lower.startsWith(closeTag, nextLt)) {
      return content.slice(gt + 1, nextLt)
    }
    pos = nextLt
  }
  return null
}

function normalizeFenceLanguage(info: string): string {
  let value = info
  if (value.endsWith('}')) {
    const openIdx = value.lastIndexOf('{')
    if (openIdx !== -1 && value.indexOf('}', openIdx + 1) === value.length - 1) {
      value = value.slice(0, openIdx)
    }
  }
  let end = value.length
  while (end > 0) {
    const code = value.charCodeAt(end - 1)
    const isAllowed =
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      code === 43 ||
      code === 35 ||
      code === 46 ||
      code === 45
    if (isAllowed) break
    end -= 1
  }
  return value.slice(0, end).toLowerCase()
}

export function artifactTitle(language: string, kind: ArtifactKind, content: string, index: number): string {
  const fallback = `${language.charAt(0).toUpperCase()}${language.slice(1)} ${index + 1}`
  let candidate = ''
  if (kind === 'markdown' || kind === 'document' || kind === 'slides') {
    candidate = firstMarkdownHeading(content) || firstLine(content)
  } else if (kind === 'html' || kind === 'app') {
    const title = extractHtmlTagText(content, 'title')
    const h1 = extractHtmlTagText(content, 'h1')
    candidate = (title ?? h1 ?? '').trim()
  } else if (kind === 'svg') {
    const title = extractHtmlTagText(content, 'title')
    candidate = (title ?? '').trim()
  } else if (kind === 'code') {
    candidate = firstLine(content)
  }
  // Sheets keep the fallback title: their first line is the header
  // row, which reads as data, not as a name.
  if (!candidate) return fallback
  return candidate.length > MAX_RICH_ARTIFACT_TITLE_LENGTH
    ? `${truncateToUtf16Length(candidate, MAX_RICH_ARTIFACT_TITLE_LENGTH - 1)}…`
    : candidate
}

function firstLine(content: string): string {
  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (trimmed) return trimmed
  }
  return ''
}

/**
 * Extract every artifact from one message's text, in order.
 *
 * Fence rules: a fence opens on a line starting (≤3 spaces indent) with
 * at least three backticks or tildes; the language is the first word of
 * the info string, lower-cased, with trailing punctuation/attributes
 * ignored. A fence closes on a line of the same marker char at least as
 * long as the opener. An unterminated fence (a message still streaming)
 * still yields an artifact with the content seen so far. Indented code
 * blocks and inline code never become artifacts.
 */
export function extractArtifacts(messageId: string, content: string): Artifact[] {
  const artifacts: Artifact[] = []
  const lines = content.split('\n')
  let fenceChar: '`' | '~' | '' = ''
  let fenceLen = 0
  let language = ''
  let body: string[] = []

  const flush = () => {
    const canonical = ARTIFACT_LANGUAGES[language]
    if (canonical) {
      const kind = artifactKindForLanguage(canonical)
      const text = body.join('\n')
      artifacts.push({
        id: `${messageId}#artifact-${artifacts.length}`,
        messageId,
        source: 'message',
        language: canonical,
        kind,
        title: artifactTitle(canonical, kind, text, artifacts.length),
        content: text,
      })
    }
    fenceChar = ''
    language = ''
    body = []
  }

  for (const line of lines) {
    if (!fenceChar) {
      const fence = matchMarkdownFence(line)
      if (fence) {
        fenceChar = fence.char
        fenceLen = fence.length
        const info = fence.info.split(/\s+/)[0] ?? ''
        language = normalizeFenceLanguage(info)
        body = []
      }
      continue
    }
    // Inside a fence: a same-char fence of >= length with no info string closes it.
    if (isMarkdownFenceClose(line, fenceChar, fenceLen)) {
      flush()
      continue
    }
    body.push(line)
  }
  if (fenceChar) flush()
  return artifacts
}

/**
 * Extract artifacts from a conversation's messages. Only assistant
 * messages produce artifacts; order follows message order.
 */
export function extractArtifactsFromMessages(
  messages: readonly { id: string; role: string; content: string }[],
): Artifact[] {
  const all: Artifact[] = []
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    all.push(...extractArtifacts(message.id, message.content))
  }
  return all
}

/* ------------------------------------------------------------------ */
/* Sheets: CSV parsing and validation                                  */
/* ------------------------------------------------------------------ */

/**
 * Parse CSV text (RFC 4180 flavour: quoted fields may contain commas,
 * newlines and `""` escaped quotes; rows end on LF, CRLF or CR) into
 * rows of string cells. Throws an Error on an unterminated quoted
 * field. A trailing row terminator does not produce an extra empty
 * row; a completely empty input parses to zero rows.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  let fieldQuoted = false

  const endField = () => {
    row.push(field)
    field = ''
    fieldQuoted = false
  }
  const endRow = () => {
    endField()
    rows.push(row)
    row = []
  }

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"' && field === '' && !fieldQuoted) {
      inQuotes = true
      fieldQuoted = true
      continue
    }
    if (ch === ',') {
      endField()
      continue
    }
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      endRow()
      continue
    }
    field += ch
  }
  if (inQuotes) throw new Error('Sheet content has an unterminated quoted field')
  if (field !== '' || row.length > 0) endRow()
  return rows
}

/**
 * Validate stored sheet content and report its shape. Throws an Error
 * with a user-facing message when the content is empty, is not
 * parseable CSV, or exceeds the sheet caps. Ragged rows are accepted:
 * the column count is the widest row, and renderers pad short rows.
 */
export function validateSheetContent(content: string): { rows: number; columns: number } {
  if (!content.trim()) throw new Error('Sheet content is empty')
  const rows = parseCsv(content)
  if (rows.length === 0) throw new Error('Sheet content is empty')
  if (rows.length > MAX_SHEET_ROWS) {
    throw new Error(`Sheet has more than ${MAX_SHEET_ROWS} rows`)
  }
  const columns = rows.reduce((max, row) => Math.max(max, row.length), 0)
  if (columns === 0) throw new Error('Sheet content is empty')
  if (columns > MAX_SHEET_COLUMNS) {
    throw new Error(`Sheet has more than ${MAX_SHEET_COLUMNS} columns`)
  }
  return { rows: rows.length, columns }
}

/**
 * Whether rich content exceeds the storage caps — the same caps the
 * server enforces before a run-produced fence is stored (see
 * `validateRichArtifactContent` in apps/server/src/rich-artifacts.ts):
 * the {@link MAX_RICH_ARTIFACT_CONTENT_LENGTH} character limit for
 * every rich kind, plus the sheet shape caps. The chat panel uses
 * this to flag a derived artifact that renders normally but was too
 * large to save to the library, instead of letting it look stored.
 * Malformed sheet content returns false: the panel already surfaces
 * its parse error, which is the honest signal for that case.
 */
export function richArtifactExceedsStorageCaps(
  kind: RichArtifactKind,
  content: string,
): boolean {
  if (content.length > MAX_RICH_ARTIFACT_CONTENT_LENGTH) return true
  if (kind !== 'sheet') return false
  let rows: string[][]
  try {
    rows = parseCsv(content)
  } catch {
    return false
  }
  if (rows.length > MAX_SHEET_ROWS) return true
  const columns = rows.reduce((max, row) => Math.max(max, row.length), 0)
  return columns > MAX_SHEET_COLUMNS
}

/* ------------------------------------------------------------------ */
/* Slides                                                              */
/* ------------------------------------------------------------------ */

/**
 * Split slides-markdown into individual slides. The separator is a
 * line containing only `---` (surrounding whitespace ignored) — the
 * same line markdown renders as a horizontal rule — but only outside
 * fenced code blocks: a `---` inside a fence (a YAML front-matter
 * example is the canonical case) is slide content, not a separator.
 * Fence tracking follows the extractor's rules (see
 * {@link extractArtifacts}): a fence opens on a line starting (≤3
 * spaces of indent) with at least three backticks or tildes, and
 * closes on a line of the same marker char, at least as long, with no
 * info string. Empty slides (including the one a leading separator
 * would create) are dropped, and each slide's content is trimmed.
 */
export function splitSlides(content: string): string[] {
  const slides: string[][] = [[]]
  let fenceChar: '`' | '~' | '' = ''
  let fenceLen = 0
  for (const line of content.split('\n')) {
    if (fenceChar) {
      slides[slides.length - 1]!.push(line)
      if (isMarkdownFenceClose(line, fenceChar, fenceLen)) {
        fenceChar = ''
        fenceLen = 0
      }
      continue
    }
    const fence = matchMarkdownFence(line)
    if (fence) {
      fenceChar = fence.char
      fenceLen = fence.length
      slides[slides.length - 1]!.push(line)
      continue
    }
    if (line.trim() === '---') {
      slides.push([])
    } else {
      slides[slides.length - 1]!.push(line)
    }
  }
  return slides
    .map((lines) => lines.join('\n').trim())
    .filter((slide) => slide.length > 0)
}

/* ------------------------------------------------------------------ */
/* Markdown tables + the sheet grid window                             */
/* ------------------------------------------------------------------ */

/**
 * Split one markdown pipe-table row into its cells. A `\|` is an
 * escaped pipe: it stays inside the cell and renders as a literal
 * `|`. Leading and trailing delimiter pipes are dropped (a trailing
 * `\|` is content, not a delimiter). Shared by the web renderer and
 * the PDF/DOCX export so a table reads identically in both — the two
 * once had private copies that both split on every pipe, escaped or
 * not, shifting the cells of any row containing `\|`.
 */
export function splitMarkdownTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '')
  const body =
    trimmed.endsWith('|') && !trimmed.endsWith('\\|') ? trimmed.slice(0, -1) : trimmed
  const cells: string[] = []
  let cell = ''
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!
    if (ch === '\\' && body[i + 1] === '|') {
      cell += '|'
      i++
    } else if (ch === '|') {
      cells.push(cell)
      cell = ''
    } else {
      cell += ch
    }
  }
  cells.push(cell)
  return cells.map((value) => value.trim())
}

/** The column window a sheet grid renders for a parsed sheet. */
export interface SheetGridWindow {
  /** Columns actually rendered: the widest row's length, capped. */
  columnCount: number
  /** The sheet's true column count: its widest row, header included. */
  totalColumns: number
  /** Whether any column is hidden by the cap. */
  columnsTruncated: boolean
}

/**
 * Column accounting for the sheet grid: the widest row governs both
 * what renders and what the truncation note reports, so a ragged
 * sheet (a body row wider than its header) can never lose columns
 * silently — the grid once capped rendering by the widest row but
 * compared the header's length for the note, so a wide body row under
 * a narrow header dropped columns with no note at all.
 */
export function sheetGridWindow(rows: readonly string[][], columnCap: number): SheetGridWindow {
  const totalColumns = rows.reduce((max, row) => Math.max(max, row.length), 0)
  const columnCount = Math.min(totalColumns, columnCap)
  return { columnCount, totalColumns, columnsTruncated: columnCount < totalColumns }
}

/** Download filename for an artifact: slugified title + language extension. */
export function artifactFilename(artifact: Pick<Artifact, 'title' | 'language' | 'filePath'>): string {
  if (artifact.filePath) return artifact.filePath.split('/').pop() ?? 'artifact.txt'
  const ext =
    artifact.language === 'markdown' ||
    artifact.language === 'document' ||
    artifact.language === 'slides'
      ? 'md'
      : artifact.language === 'sheet'
        ? 'csv'
        : artifact.language === 'app'
          ? 'html'
          : artifact.language === 'javascript'
          ? 'js'
          : artifact.language === 'typescript'
            ? 'ts'
            : artifact.language === 'bash'
              ? 'sh'
              : artifact.language
  const slug = artifact.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return `${slug || 'artifact'}.${ext}`
}
