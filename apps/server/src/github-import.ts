/**
 * Read skills and plugins from a public GitHub link (Settings → Apps & tools).
 *
 * Only GitHub's own hosts are contacted, without credentials, through the
 * shared SSRF-safe fetch, and every redirect is checked against the same host
 * list. A link is resolved to one commit first and every file is read at that
 * commit, so Add saves exactly what the preview showed. Links and paths inside
 * the content only ever select files of that same commit; nothing is run.
 */
import { posix } from 'node:path'
import {
  parseMcpServersJson,
  parseSkillMarkdown,
  toSlug,
  type OrgImportContentPreview,
  type OrgImportPreview,
  type ParsedMcpImportEntry,
  type ParsedSkill,
} from '@morehelm/shared'
import { MAX_MCPB_ARCHIVE_BYTES } from './mcpb-archive.js'
import { MAX_SKILL_CONTENT_LENGTH } from './org-skills.js'
import { SsrfRedirectError, SsrfResponseTooLargeError, ssrfSafeFetch } from './ssrf.js'
import { BadRequestError, HttpError, NotFoundError } from './tenancy.js'

const GITHUB_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
])
const MAX_REDIRECTS = 3
const TIME_LIMIT_MS = 30_000
const DOWNLOAD_TIME_LIMIT_MS = 60_000
const MAX_TREE_BYTES = 8 * 1024 * 1024
const MAX_FILE_BYTES = 256 * 1024
const MAX_SKILLS = 50
const MAX_MCP_SERVERS = 50
const MAX_MCP_FILES = 10
const MAX_PATH_LENGTH = 1000
const MAX_PLUGIN_CHOICES = 300
const MAX_LISTED = 20
/** `source_repo` holds at most this much. */
const MAX_LINK_LENGTH = 500
const PARALLEL_READS = 8

/** Characters a reviewer cannot see but an agent reads. A few joiners are normal: emoji are built with them. */
export const HIDDEN_TEXT_RE =
  /(?!^\uFEFF)(?![\u200D\uFE0E\uFE0F])[\p{Default_Ignorable_Code_Point}\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]|[\u200D\uFE0E\uFE0F]{3}/u

/** Commits GitHub also serves from forks and proposed changes, under this repository's name. */
const ANY_AUTHOR_REF_RE = /^([0-9a-f]{7,40}|(refs\/)?pull\/.+)$/i

const BAD_LINK =
  'Paste a link to a public GitHub repository, a folder in one, a SKILL.md file, or a .mcpb file in a release.'

type GithubTarget =
  | { kind: 'release'; url: string; filename: string }
  | {
      kind: 'tree'
      owner: string
      repo: string
      /** Path segments after `tree` or `blob`; the branch may take up more than one. */
      rest: string[]
      file: boolean
      commit: string | null
      plugin: string | null
    }

export interface GithubContent {
  source: NonNullable<OrgImportContentPreview['source']>
  skills: Array<ParsedSkill & { sourceLink: string }>
  plugin: { slug: string; name: string; description: string; version: string } | null
  mcpServers: Array<ParsedMcpImportEntry & { slug: string }>
  notTaken: OrgImportContentPreview['notTaken']
}

type GithubImport = Exclude<OrgImportPreview, OrgImportContentPreview> | ({ kind: 'content' } & GithubContent)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replaceAll('\0', '').trim().slice(0, max) : ''
}

export function parseGithubLink(raw: string): GithubTarget {
  let url: URL
  let parts: string[]
  try {
    url = new URL(/^(www\.)?github\.com\//i.test(raw.trim()) ? `https://${raw.trim()}` : raw.trim())
    parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
  } catch {
    throw new BadRequestError(BAD_LINK)
  }
  const [owner = '', rawRepo = '', view, ...rest] = parts
  const repo = rawRepo.replace(/\.git$/, '')
  if (
    url.protocol !== 'https:' ||
    !['github.com', 'www.github.com'].includes(url.hostname) ||
    url.port ||
    url.username ||
    url.password ||
    !/^[\w-]{1,100}$/.test(owner) ||
    !/^[\w.-]{1,100}$/.test(repo) ||
    /^\.+$/.test(repo)
  ) {
    throw new BadRequestError(BAD_LINK)
  }
  if (view === 'releases') {
    const filename = rest.at(-1) ?? ''
    if (rest.length !== 3 || !rest.includes('download') || !/^[^/\\]+\.mcpb$/i.test(filename)) {
      throw new BadRequestError(
        'For a release, copy the link of the .mcpb file itself. It is listed under Assets.',
      )
    }
    return { kind: 'release', url: `https://github.com${url.pathname}`, filename }
  }
  if (view !== undefined && ((view !== 'tree' && view !== 'blob') || rest.length === 0)) {
    throw new BadRequestError(BAD_LINK)
  }
  const extra = new URLSearchParams(url.hash.slice(1))
  const commit = extra.get('commit')
  return {
    kind: 'tree',
    owner,
    repo,
    rest: view === undefined ? ['HEAD'] : rest,
    file: view === 'blob',
    commit: commit && /^[0-9a-f]{40}$/.test(commit) ? commit : null,
    plugin: extra.get('plugin'),
  }
}

/** One GET on GitHub's hosts, following only redirects that stay on them. */
async function githubGet(
  startUrl: string,
  options: { maxBytes: number; accept?: string; signal: AbortSignal; fetchFn?: typeof fetch },
): Promise<Response> {
  const headers = { 'user-agent': 'MoreHelm', accept: options.accept ?? '*/*' }
  let target = startUrl
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const url = new URL(target)
    if (url.protocol !== 'https:' || url.port || url.username || !GITHUB_HOSTS.has(url.hostname)) {
      throw new HttpError(502, 'GitHub sent MoreHelm to another site, so nothing was read.')
    }
    let location: string | null
    try {
      const res = options.fetchFn
        ? await options.fetchFn(url.href, { headers, redirect: 'manual', signal: options.signal })
        : await ssrfSafeFetch(url.href, {
            headers,
            signal: options.signal,
            timeoutMs: DOWNLOAD_TIME_LIMIT_MS,
            requireHttps: true,
            maxLength: 8192,
            label: 'GitHub link',
            maxResponseBytes: ({ status }) => (status === 200 ? options.maxBytes : 'discard'),
          })
      if (res.status < 300 || res.status >= 400) return res
      location = res.headers.get('location')
    } catch (err) {
      if (err instanceof SsrfResponseTooLargeError) {
        throw new BadRequestError('That is too big to add from a link. Link to one folder or file instead.')
      }
      if (!(err instanceof SsrfRedirectError)) {
        throw new HttpError(502, 'MoreHelm could not reach GitHub. Try again in a moment.')
      }
      location = err.location
    }
    if (!location) break
    target = new URL(location, url).href
  }
  throw new HttpError(502, 'GitHub sent too many redirects, so nothing was read.')
}

function assertFound(res: Response): void {
  if (res.ok) return
  if (res.status === 404 || res.status === 422) {
    throw new NotFoundError('Nothing was found at that link. Check it, and that the repository is public.')
  }
  if (res.status === 403 || res.status === 429) {
    throw new HttpError(503, 'GitHub is limiting how often MoreHelm may ask. Try again in an hour.')
  }
  throw new HttpError(502, 'GitHub had a problem answering. Try again in a moment.')
}

const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/')

/** The files of one commit. */
class Commit {
  constructor(
    private readonly rawBase: string,
    readonly files: ReadonlyMap<string, number>,
    private readonly get: (url: string, maxBytes: number, accept?: string) => Promise<Response>,
  ) {}

  async read(path: string): Promise<string> {
    const res = await this.get(`${this.rawBase}/${encodePath(path)}`, MAX_FILE_BYTES)
    assertFound(res)
    return res.text()
  }

  async readJson(path: string): Promise<Record<string, unknown>> {
    let parsed: unknown
    const raw = await this.read(path)
    try {
      parsed = JSON.parse(raw)
    } catch {
      parsed = null
    }
    if (!isRecord(parsed)) throw new BadRequestError(`${path} is not valid JSON, so it cannot be added.`)
    return parsed
  }
}

const folderName = (path: string) => posix.dirname(path).replace(/^\.$/, '')
const inFolder = (path: string, folder: string) => folder === '' || path.startsWith(`${folder}/`)

/** Walks up from the file, so many folders cost no more than one. */
function inAnyFolder(path: string, folders: ReadonlySet<string>): boolean {
  let folder = path
  while (folder) {
    folder = folderName(folder)
    if (folders.has(folder)) return true
  }
  return false
}

/** A path from a manifest, kept inside the repository. Null when it points outside. */
function repoPath(root: string, relative: string): string | null {
  const joined = posix.normalize(posix.join('/', root, relative)).replace(/^\/|\/$/g, '')
  return inFolder(joined, root) || joined === root ? joined : null
}

function pathList(root: string, value: unknown): string[] {
  const list = typeof value === 'string' ? [value] : Array.isArray(value) ? value : []
  return list
    .filter((item): item is string => typeof item === 'string')
    .map((item) => repoPath(root, item))
    .filter((item): item is string => item !== null)
}

class NotTaken {
  private readonly groups = new Map<string, Set<string>>()

  add(label: string, item: string): void {
    const group = this.groups.get(label) ?? new Set()
    this.groups.set(label, group.add(item))
  }

  list(): OrgImportContentPreview['notTaken'] {
    return [...this.groups].map(([label, items]) => ({
      label,
      items: [...items].slice(0, MAX_LISTED),
      total: items.size,
    }))
  }
}

const HOOK_RE = /(^|\/)hooks(\/|\.json$)/i
const AGENT_RE = /(^|\/)agents\/.+\.md$/i
const CODE_FOLDER_RE = /(^|\/)(scripts|bin)\//i
const CODE_FILE_RE = /\.(py|sh|bash|zsh|ps1|bat|cmd|js|mjs|cjs|ts|tsx|rb|pl|php|lua|go|rs|exe|dll|so|dylib|jar|wasm)$/i
const PLUGIN_PART_RE = /(^|\/)(\.lsp\.json$|output-styles\/|themes\/|monitors\/)|\.mcpb$/i

/** `atPinnedCommit` reads the commit the link carries (Add) instead of the newest one (preview). */
export async function readGithubLink(
  raw: string,
  options: { atPinnedCommit?: boolean; fetchFn?: typeof fetch } = {},
): Promise<GithubImport> {
  const target = parseGithubLink(raw)
  const signal = AbortSignal.timeout(target.kind === 'release' ? DOWNLOAD_TIME_LIMIT_MS : TIME_LIMIT_MS)
  const get = (url: string, maxBytes: number, accept?: string) =>
    githubGet(url, { maxBytes, accept, signal, fetchFn: options.fetchFn })

  if (target.kind === 'release') {
    const res = await get(target.url, MAX_MCPB_ARCHIVE_BYTES)
    assertFound(res)
    return {
      kind: 'mcpb',
      filename: target.filename,
      archiveBase64: Buffer.from(await res.arrayBuffer()).toString('base64'),
    }
  }

  const { owner, repo, rest } = target
  if (options.atPinnedCommit && !target.commit) {
    throw new BadRequestError('Check the link first, then add it.')
  }
  const api = `https://api.github.com/repos/${owner}/${repo}`
  let ref = rest[0]!
  let refParts = 1
  let commit = options.atPinnedCommit ? target.commit : null
  // A branch name may hold slashes, so the link alone does not say where it ends.
  while (commit === null) {
    const res = await get(`${api}/commits/${encodeURIComponent(ref)}`, 1024, 'application/vnd.github.sha')
    if (res.status === 422 && refParts < Math.min(rest.length, 6)) {
      ref = rest.slice(0, ++refParts).join('/')
      continue
    }
    assertFound(res)
    commit = (await res.text()).trim()
    if (!/^[0-9a-f]{40}$/.test(commit)) {
      throw new HttpError(502, 'GitHub had a problem answering. Try again in a moment.')
    }
  }

  const treeRes = await get(`${api}/git/trees/${commit}?recursive=1`, MAX_TREE_BYTES)
  assertFound(treeRes)
  const tree = (await treeRes.json()) as {
    truncated?: boolean
    tree?: Array<{ path: string; mode: string; type: string; size?: number }>
  }
  if (
    tree.truncated ||
    !Array.isArray(tree.tree) ||
    tree.tree.some((entry) => entry.path.length > MAX_PATH_LENGTH)
  ) {
    throw new BadRequestError('This repository is too big to add from a link.')
  }
  const files = new Map<string, number>()
  for (const entry of tree.tree) {
    // Mode 120000 is a symbolic link; what it points at is not what a reviewer sees here.
    if (entry.type === 'blob' && entry.mode !== '120000') files.set(entry.path, entry.size ?? 0)
  }
  const repoAtCommit = new Commit(
    `https://raw.githubusercontent.com/${owner}/${repo}/${commit}`,
    files,
    get,
  )

  const linkTo = (view: 'tree' | 'blob', path: string, plugin?: string | null, slug?: string) => {
    const extra = new URLSearchParams({
      commit: commit!,
      ...(plugin ? { plugin } : {}),
      ...(slug ? { slug } : {}),
    })
    const link = `https://github.com/${owner}/${repo}/${view}/${encodeURIComponent(ref)}${path ? `/${encodePath(path)}` : ''}#${extra}`
    if (link.length > MAX_LINK_LENGTH) throw new BadRequestError('This link is too long to keep.')
    return link
  }

  const path = rest.slice(refParts).join('/').replace(/\/$/, '')
  const manifestLink = /^(?:(.*)\/)?\.claude-plugin(?:\/(?:plugin|marketplace)\.json)?$/.exec(path)
  const root = manifestLink ? (manifestLink[1] ?? '') : path
  const notTaken = new NotTaken()

  if (target.file && !manifestLink) {
    if (posix.basename(path) !== 'SKILL.md') throw new BadRequestError(BAD_LINK)
    if (!files.has(path)) assertFound(new Response(null, { status: 404 }))
    return content([path], null, 'blob', path)
  }
  if (root && ![...files.keys()].some((file) => inFolder(file, root))) {
    assertFound(new Response(null, { status: 404 }))
  }

  const at = (folder: string, name: string) => (folder ? `${folder}/${name}` : name)
  const marketplacePath = at(root, '.claude-plugin/marketplace.json')
  if (files.has(marketplacePath)) {
    const marketplace = await repoAtCommit.readJson(marketplacePath)
    const base = isRecord(marketplace.metadata) ? text(marketplace.metadata.pluginRoot, 200) : ''
    const entries = (Array.isArray(marketplace.plugins) ? marketplace.plugins : [])
      .filter(isRecord)
      .filter((entry) => text(entry.name, 100))
      .slice(0, MAX_PLUGIN_CHOICES)
    const only = entries.length === 1 ? text(entries[0]!.name, 100) : null
    const wanted = target.plugin ?? only
    const chosen = wanted ? entries.find((entry) => text(entry.name, 100) === wanted) : undefined
    if (target.plugin && !chosen) {
      throw new NotFoundError(`"${target.plugin}" is no longer in this plugin list.`)
    }
    const folderOf = (entry: Record<string, unknown>) =>
      typeof entry.source === 'string'
        ? repoPath(root, entry.source.startsWith('./') ? entry.source : posix.join(base, entry.source))
        : null
    const chosenRoot = chosen ? folderOf(chosen) : null
    if (chosen && chosenRoot !== null) return plugin(chosenRoot, chosen, wanted)
    if (entries.length === 0) throw new BadRequestError('This plugin list is empty.')
    return {
      kind: 'choose',
      name: text(marketplace.name, 120) || repo,
      plugins: entries.map((entry) => {
        const name = text(entry.name, 100)
        const source = isRecord(entry.source) ? entry.source : {}
        return {
          name,
          description: text(entry.description, 500),
          ...(folderOf(entry) !== null
            ? { link: linkTo('tree', root, name) }
            : { elsewhere: text(source.repo ?? source.url ?? source.package, 200) || 'another place' }),
        }
      }),
    }
  }

  if (files.has(at(root, '.claude-plugin/plugin.json'))) return plugin(root, null, null)

  const found = [...files.keys()].filter(
    (file) => inFolder(file, root) && posix.basename(file) === 'SKILL.md',
  )
  if (found.length === 0) {
    throw new NotFoundError('There are no skills or plugins at that link. A skill is a file called SKILL.md.')
  }
  return content(found, null, 'tree', root)

  async function plugin(
    folder: string,
    entry: Record<string, unknown> | null,
    choice: string | null,
  ): Promise<GithubImport> {
    const manifestPath = at(folder, '.claude-plugin/plugin.json')
    const own = files.has(manifestPath) ? await repoAtCommit.readJson(manifestPath) : {}
    const manifest = { ...own, ...entry }
    // A plugin list entry says exactly which parts it means; a plugin's own file adds to the usual folders.
    const folders = (key: 'skills' | 'commands') =>
      entry?.[key] !== undefined
        ? pathList(folder, entry[key])
        : [at(folder, key), ...pathList(folder, own[key])]
    const all = [...files.keys()].filter((file) => inFolder(file, folder))
    const skillFolders = new Set(folders('skills'))
    let skillPaths = all.filter((file) => {
      if (posix.basename(file) !== 'SKILL.md') return false
      const home = folderName(file)
      return skillFolders.has(home) || (home !== '' && skillFolders.has(folderName(home)))
    })
    if (skillPaths.length === 0) skillPaths = all.filter((file) => file === at(folder, 'SKILL.md'))
    const commandFolders = new Set(folders('commands'))
    const commandPaths = all.filter(
      (file) =>
        /\.md$/i.test(file) &&
        !/^(readme|skill)\.md$/i.test(posix.basename(file)) &&
        (commandFolders.has(file) || inAnyFolder(file, commandFolders)),
    )

    const mcpSource = manifest.mcpServers ?? './.mcp.json'
    const mcpJson = isRecord(mcpSource) ? [JSON.stringify({ mcpServers: mcpSource })] : []
    const mcpFiles = [...new Set(pathList(folder, mcpSource))].filter(
      (file) => files.has(file) && file.endsWith('.json'),
    )
    if (mcpFiles.length > MAX_MCP_FILES) {
      throw new BadRequestError(`This plugin keeps its MCP servers in more than ${MAX_MCP_FILES} files.`)
    }
    for (const file of mcpFiles) mcpJson.push(await repoAtCommit.read(file))
    const mcpServers = new Map<string, GithubContent['mcpServers'][number]>()
    for (const parsed of mcpJson.map(parseMcpServersJson)) {
      for (const error of parsed.errors) notTaken.add('MCP servers that cannot be read', error.name)
      for (const server of parsed.entries) {
        const slug = toSlug(server.name)
        if (!slug) notTaken.add('MCP servers that cannot be read', server.name)
        else if (/\$\{CLAUDE_PLUGIN_/.test(JSON.stringify([server.command, server.args, server.url]))) {
          notTaken.add("MCP servers that need the plugin's own program files", server.name)
        } else if (HIDDEN_TEXT_RE.test([server.command, ...(server.args ?? [])].join(' '))) {
          notTaken.add('MCP servers with hidden characters', server.name)
        } else mcpServers.set(slug, { ...server, slug })
      }
    }
    if (mcpServers.size > MAX_MCP_SERVERS) {
      throw new BadRequestError(`This plugin has more than ${MAX_MCP_SERVERS} MCP servers.`)
    }

    for (const key of ['hooks', 'agents', 'lspServers', 'outputStyles', 'monitors', 'settings']) {
      if (manifest[key] !== undefined) {
        notTaken.add(key === 'hooks' ? 'Hooks' : key === 'agents' ? 'Agents' : 'Other plugin parts', `${key} in the plugin's settings`)
      }
    }
    const name = text(manifest.name, 120) || posix.basename(folder) || repo
    const slug = toSlug(name)
    if (!slug) throw new BadRequestError('This plugin has no usable name.')
    return content([...skillPaths, ...commandPaths], {
      folder,
      mcpServers: [...mcpServers.values()],
      details: {
        slug,
        name,
        description: text(manifest.description, 500),
        version: text(manifest.version, 40) || '1.0.0',
      },
    }, 'tree', choice ? root : folder, choice)
  }

  async function content(
    paths: string[],
    fromPlugin: {
      folder: string
      details: NonNullable<GithubContent['plugin']>
      mcpServers: GithubContent['mcpServers']
    } | null,
    view: 'tree' | 'blob',
    linkPath: string,
    choice: string | null = null,
  ): Promise<GithubImport> {
    if (paths.length > MAX_SKILLS) {
      throw new BadRequestError(`There are more than ${MAX_SKILLS} skills here. Link to one folder instead.`)
    }
    const link = linkTo(view, linkPath, choice, fromPlugin?.details.slug)
    const readable = paths.filter((file) => {
      if (files.get(file)! <= MAX_FILE_BYTES) return true
      notTaken.add('Skills that are too long or empty', file)
      return false
    })
    const texts: string[] = []
    for (let i = 0; i < readable.length; i += PARALLEL_READS) {
      texts.push(
        ...(await Promise.all(
          readable.slice(i, i + PARALLEL_READS).map((file) => repoAtCommit.read(file)),
        )),
      )
    }
    const skills = new Map<string, GithubContent['skills'][number]>()
    readable.forEach((file, i) => {
      const body = texts[i]!
      const isSkill = posix.basename(file) === 'SKILL.md'
      const parsed = parseSkillMarkdown(
        isSkill ? posix.basename(folderName(file)) || repo : posix.basename(file),
        body,
      )
      if (!body.trim() || body.length > MAX_SKILL_CONTENT_LENGTH || body.includes('\0')) {
        notTaken.add('Skills that are too long or empty', file)
      } else if (skills.has(parsed.slug)) {
        notTaken.add('More skills with the same name', file)
      } else {
        skills.set(parsed.slug, {
          ...parsed,
          sourceLink: fromPlugin ? link : linkTo('blob', file),
        })
      }
    })

    const taken = new Set(paths)
    const allSkills = [...files.keys()].filter((file) => posix.basename(file) === 'SKILL.md')
    const skillFolders = new Set(allSkills.filter((file) => taken.has(file)).map(folderName))
    const otherSkillFolders = new Set(allSkills.filter((file) => !taken.has(file)).map(folderName))
    for (const file of files.keys()) {
      if (taken.has(file)) continue
      const besideSkill = inAnyFolder(file, skillFolders)
      if (!besideSkill) {
        if (!fromPlugin || !inFolder(file, fromPlugin.folder)) continue
        if (inAnyFolder(file, otherSkillFolders)) continue
      }
      if (HOOK_RE.test(file)) notTaken.add('Hooks', file)
      else if (AGENT_RE.test(file)) notTaken.add('Agents', file)
      else if ((CODE_FOLDER_RE.test(file) || CODE_FILE_RE.test(file))) notTaken.add('Scripts and programs', file)
      else if (PLUGIN_PART_RE.test(file)) notTaken.add('Other plugin parts', file)
      else if (besideSkill) notTaken.add('Other files that came with a skill', file)
    }

    return {
      kind: 'content',
      source: { link, repo: `${owner}/${repo}`, commit: commit!, anyAuthor: ANY_AUTHOR_REF_RE.test(ref) },
      skills: [...skills.values()],
      plugin: fromPlugin?.details ?? null,
      mcpServers: fromPlugin?.mcpServers ?? [],
      notTaken: notTaken.list(),
    }
  }
}
