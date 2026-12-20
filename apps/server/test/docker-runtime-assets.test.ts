/**
 * The Docker image has to ship everything the server reads off the repo
 * layout, and the hub has to serve the install assets a bare machine needs.
 *
 * This suite exists because neither was true, and the gaps compounded.
 * The runtime stage copied the server, the SPA and the manifests but not
 * `scripts/`, so the pairing wizard's one-liner 404'd in the primary Docker
 * deployment. Fixing only that wouldn't have made pairing work,
 * though: `curl <hub>/install.sh | bash` runs with no checkout beside it and
 * node mode clones no source, so the installer reached service setup, found
 * no launchd/systemd templates, and died unless the machine happened to
 * carry an authenticated `gh` to fetch them from GitHub. The hub now serves the
 * templates too, and the installer asks the hub before it asks GitHub.
 *
 * Underneath both sat a third gap that made the wizard's command a no-op in
 * every deployment. Bash leaves `BASH_SOURCE` empty when a script arrives on
 * stdin, so install.sh's "run unless sourced" guard read a piped install as
 * a sourced file and exited 0 having printed nothing. A 404 at least tells
 * you something went wrong, which is why the piped shape gets its own test
 * below rather than being covered by sourcing the functions.
 *
 * The guard half matters more than the fix half. A list of paths copied into
 * a test rots the first time someone adds a runtime file, so the required
 * paths are derived from the code that reads them — the install asset list,
 * the legal document names, the version manifest candidates, the web bundle
 * default, the image's own entry point — and a scan fails on any
 * `import.meta.url` layout read this file doesn't already account for.
 * Adding a runtime file therefore means teaching the Dockerfile and this
 * guard about it, or watching a test go red, rather than shipping an image
 * that quietly serves a stub or a 404.
 *
 * Operator-configured paths aren't in scope here. The desktop update feed
 * (`OVERSEEKER_UPDATES_DIR`) and the TLS certificate files are mounted by
 * whoever runs the hub, so the image can't ship them and shouldn't pretend
 * to; both degrade with a named error or a documented 404.
 */
import { execFile } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { buildApp, INSTALL_ASSETS } from '../src/app.js'
import { createTestDb } from './helpers/db.js'

const execFileAsync = promisify(execFile)
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))

function readRepo(relative: string): string {
  return readFileSync(join(REPO_ROOT, relative), 'utf8')
}

/** Resolve a `new URL(relative, import.meta.url)` against the file holding it. */
function resolveLayoutPath(fromFile: string, relative: string): string {
  const resolved = posix.normalize(posix.join(posix.dirname(fromFile), relative))
  return resolved === '.' ? '' : resolved.replace(/\/+$/, '')
}

function derive(source: string, pattern: RegExp, what: string): string {
  const match = source.match(pattern)
  if (!match?.[1]) {
    throw new Error(
      `the Docker runtime-asset guard couldn't derive ${what} from the source any more. ` +
        'The code moved or changed shape; teach test/docker-runtime-assets.test.ts the new shape ' +
        'instead of deleting the assertion, because this is what stops the image shipping without it.',
    )
  }
  return match[1]
}

interface RequiredPath {
  path: string
  why: string
  /** False for build output, which a clean checkout doesn't have yet. */
  inCheckout: boolean
}

/**
 * Every repo-layout path the running server reads, derived from the reader.
 *
 * Each block names the code it mirrors. If a block's pattern stops matching,
 * `derive` throws with instructions rather than letting the list shrink.
 */
function requiredRuntimePaths(): RequiredPath[] {
  const required: RequiredPath[] = []

  // apps/server/src/app.ts: the built SPA, served when WEB_DIST isn't set.
  const appTs = readRepo('apps/server/src/app.ts')
  const webDist = resolveLayoutPath(
    'apps/server/src/app.ts',
    derive(appTs, /DEFAULT_WEB_DIST = fileURLToPath\(new URL\('([^']+)'/, 'the web bundle directory'),
  )
  required.push({
    path: `${webDist}/index.html`,
    why: 'the static integration serves the SPA from here',
    inCheckout: false,
  })

  // apps/server/src/app.ts: every install asset the hub has a route for.
  const installDir = resolveLayoutPath(
    'apps/server/src/app.ts',
    derive(appTs, /\['(\.\.\/[^']*scripts\/install\/)',/, 'the install asset directory'),
  )
  for (const asset of INSTALL_ASSETS) {
    required.push({
      path: `${installDir}/${asset.file}`,
      why: `the hub serves it at ${asset.route} for the pairing wizard`,
      inCheckout: true,
    })
  }

  // apps/server/src/app-version.ts: the manifests the version is read from.
  // Both candidates count. The fallback existing is what keeps a layout
  // change from reporting "unknown" instead of failing loudly.
  const versionTs = readRepo('apps/server/src/app-version.ts')
  const candidates = derive(
    versionTs,
    /PACKAGE_VERSION_CANDIDATES = \[([^\]]+)\]/,
    'the version manifest candidates',
  )
  const candidatePaths = [...candidates.matchAll(/'([^']+)'/g)].map((m) => m[1] as string)
  expect(candidatePaths.length, 'version manifest candidates').toBeGreaterThan(0)
  for (const candidate of candidatePaths) {
    required.push({
      path: resolveLayoutPath('apps/server/src/app-version.ts', candidate),
      why: 'resolveAppVersion reads the running version from it',
      inCheckout: true,
    })
  }

  // apps/server/src/routes/legal.ts: the real legal documents. These have
  // in-code fallbacks, which is exactly why they belong in the guard — a
  // missing file doesn't crash anything, it just serves a stub summary as
  // though it were the terms someone is accepting.
  const legalTs = readRepo('apps/server/src/routes/legal.ts')
  const legalRoot = resolveLayoutPath(
    'apps/server/src/routes/legal.ts',
    derive(legalTs, /const REPO_ROOT = fileURLToPath\(new URL\('([^']+)'/, 'the legal document root'),
  )
  const legalFiles = [...legalTs.matchAll(/readLegalFile\('([^']+)'/g)].map((m) => m[1] as string)
  expect(legalFiles.length, 'legal documents read from the repo root').toBeGreaterThan(0)
  for (const file of legalFiles) {
    required.push({
      path: legalRoot ? `${legalRoot}/${file}` : file,
      why: 'GET /api/legal/documents serves it, and silently serves a stub without it',
      inCheckout: true,
    })
  }

  // The image's own entry point, so dropping the server source can't pass.
  const dockerfile = readRepo('Dockerfile')
  required.push({
    path: derive(dockerfile, /^CMD \["tsx", "([^"]+)"\]/m, 'the container entry point'),
    why: "it's what the container runs",
    inCheckout: true,
  })

  return required
}

interface CopyInstruction {
  from: string | null
  sources: string[]
  dest: string
  raw: string
}

/**
 * The runtime stage's COPY instructions.
 *
 * This is a deliberately small parser for the Dockerfile this repo actually
 * has: one instruction per line, unquoted paths, flags before the paths. It
 * throws on shapes it can't read (JSON-array form, globs) rather than
 * guessing, since a guard that guesses wrong is worse than one that stops
 * and asks to be taught.
 */
function runtimeCopies(): CopyInstruction[] {
  const text = readRepo('Dockerfile').replace(/\\\r?\n\s*/g, ' ')
  const copies: CopyInstruction[] = []
  let stage: string | null = null
  let sawRuntime = false

  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const from = trimmed.match(/^FROM\s+\S+(?:\s+AS\s+(\S+))?/i)
    if (from) {
      stage = from[1] ?? null
      if (stage === 'runtime') sawRuntime = true
      continue
    }
    if (stage !== 'runtime' || !/^COPY\s+/i.test(trimmed)) continue
    if (trimmed.includes('[') || trimmed.includes('"') || trimmed.includes('*')) {
      throw new Error(
        `the Docker runtime-asset guard can't parse this COPY yet: ${trimmed}. ` +
          'Teach the parser in test/docker-runtime-assets.test.ts about it.',
      )
    }
    const tokens = trimmed.replace(/^COPY\s+/i, '').split(/\s+/)
    let fromStage: string | null = null
    const paths: string[] = []
    for (const token of tokens) {
      const flag = token.match(/^--from=(.+)$/)
      if (flag?.[1]) fromStage = flag[1]
      else if (!token.startsWith('--')) paths.push(token)
    }
    const dest = paths.pop()
    if (!dest || paths.length === 0) throw new Error(`unreadable COPY in the runtime stage: ${trimmed}`)
    copies.push({ from: fromStage, sources: paths, dest, raw: trimmed })
  }

  if (!sawRuntime) throw new Error('the Dockerfile has no stage named "runtime" any more')
  return copies
}

/** A path as the image sees it under /app, with the repo root as ''. */
function normalizeImagePath(path: string): string {
  let normalized = path.replace(/\/+$/, '')
  if (normalized === '/app' || normalized === '.') return ''
  if (normalized.startsWith('/app/')) normalized = normalized.slice('/app/'.length)
  if (normalized.startsWith('./')) normalized = normalized.slice(2)
  return normalized
}

// Directories a stage produces rather than the checkout holding them, so a
// clean tree that hasn't built the SPA yet still reads them as directories.
const BUILD_OUTPUT_DIRS = new Set(['apps/web/dist', 'node_modules'])

function isDirectorySource(source: string): boolean {
  if (BUILD_OUTPUT_DIRS.has(source)) return true
  try {
    return statSync(join(REPO_ROOT, source)).isDirectory()
  } catch {
    return false
  }
}

/**
 * True when this COPY lands `required` at that same path under /app.
 *
 * Landing somewhere else doesn't count. The server resolves these paths
 * from its own module, so a file copied to the wrong place is a file the
 * server still can't find.
 */
function copyCovers(copy: CopyInstruction, required: string): boolean {
  const dest = normalizeImagePath(copy.dest)
  const destIsDirectory = copy.dest.endsWith('/') || dest === '' || copy.sources.length > 1
  for (const rawSource of copy.sources) {
    const source = normalizeImagePath(rawSource)
    if (isDirectorySource(source)) {
      // Copying a directory copies its contents into the destination.
      if (!required.startsWith(`${source}/`)) continue
      const landed = dest ? dest + required.slice(source.length) : required.slice(source.length + 1)
      if (landed === required) return true
    } else {
      if (source !== required) continue
      const landed = destIsDirectory
        ? dest
          ? `${dest}/${posix.basename(source)}`
          : posix.basename(source)
        : dest
      if (landed === required) return true
    }
  }
  return false
}

/**
 * One .dockerignore pattern as a regular expression.
 *
 * Docker's matching isn't gitignore's: `*` and `?` don't cross a slash,
 * `**` does, and a pattern with no slash still anchors at the context root.
 * That's why `*.md` in this repo drops the root README while leaving
 * `scripts/install/README.md` alone, which is worth getting right here
 * because the opposite reading would report install assets as excluded
 * when they aren't.
 */
function dockerignoreRegex(pattern: string): RegExp {
  const cleaned = pattern.replace(/^\//, '').replace(/\/$/, '')
  let expression = ''
  for (let i = 0; i < cleaned.length; i += 1) {
    if (cleaned.startsWith('**/', i)) {
      expression += '(?:.*/)?'
      i += 2
    } else if (cleaned.startsWith('**', i)) {
      expression += '.*'
      i += 1
    } else if (cleaned[i] === '*') {
      expression += '[^/]*'
    } else if (cleaned[i] === '?') {
      expression += '[^/]'
    } else {
      expression += (cleaned[i] as string).replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`^${expression}$`)
}

/** True when .dockerignore keeps `path` out of the build context. */
function isIgnored(path: string): boolean {
  let ignored = false
  for (const line of readRepo('.dockerignore').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const negated = trimmed.startsWith('!')
    const regex = dockerignoreRegex(negated ? trimmed.slice(1) : trimmed)
    // A pattern that matches a directory takes everything under it too.
    const segments = path.split('/')
    const candidates = segments.map((_, index) => segments.slice(0, index + 1).join('/'))
    if (candidates.some((candidate) => regex.test(candidate))) ignored = !negated
  }
  return ignored
}

function serverSourceFiles(directory = 'apps/server/src'): string[] {
  const files: string[] = []
  for (const entry of readdirSync(join(REPO_ROOT, directory), { withFileTypes: true })) {
    const relative = `${directory}/${entry.name}`
    if (entry.isDirectory()) files.push(...serverSourceFiles(relative))
    else if (entry.name.endsWith('.ts')) files.push(relative)
  }
  return files.sort()
}

describe('the Docker image ships what the server reads', () => {
  it('accounts for every repo-layout read in the server', () => {
    const reads: string[] = []
    for (const file of serverSourceFiles()) {
      const source = readRepo(file)
      for (const match of source.matchAll(/new URL\(\s*([^,]+?)\s*,\s*import\.meta\.url\s*\)/g)) {
        reads.push(`${file}: ${(match[1] as string).trim()}`)
      }
      // A layout read that isn't a `new URL(...)` would slip past the scan
      // above, so anything else touching import.meta.url in code counts too.
      for (const line of source.split('\n')) {
        const trimmed = line.trim()
        if (trimmed.startsWith('*') || trimmed.startsWith('//')) continue
        if (trimmed.includes('import.meta.url') && !trimmed.includes('new URL(')) {
          reads.push(`${file}: bare import.meta.url in ${trimmed}`)
        }
      }
    }

    // Each entry has a matching block in requiredRuntimePaths(). A new one
    // means the server learned to read another file off the layout, and the
    // image needs it before anyone finds out in production.
    expect(
      reads.sort(),
      'a repo-layout read changed. Add its path to requiredRuntimePaths() and to the ' +
        'Dockerfile runtime stage, then list it here — that is the whole point of this guard.',
    ).toEqual(
      [
        "apps/server/src/app-version.ts: relative",
        "apps/server/src/app.ts: '../../web/dist'",
        'apps/server/src/app.ts: relative + file',
        "apps/server/src/routes/legal.ts: '../../../..'",
      ].sort(),
    )
  })

  it('copies every derived runtime path into the runtime stage, at the path the server resolves', () => {
    const copies = runtimeCopies()
    expect(copies.length).toBeGreaterThan(0)

    for (const required of requiredRuntimePaths()) {
      if (required.inCheckout) {
        expect(
          () => statSync(join(REPO_ROOT, required.path)),
          `${required.path} is read at runtime but isn't in the checkout`,
        ).not.toThrow()
      }
      const covering = copies.filter((copy) => copyCovers(copy, required.path))
      expect(
        covering.map((copy) => copy.raw),
        `the Docker runtime stage doesn't ship ${required.path}, and ${required.why}. ` +
          'Copy it in the Dockerfile; the checkout working is not evidence the image does.',
      ).not.toEqual([])

      // A COPY from the build context can't bring in a file .dockerignore
      // ate. Copying a directory makes that failure silent, since the build
      // succeeds with the remaining files. Stage output is exempt: the SPA
      // bundle is ignored in the context on purpose and built in the image.
      if (covering.every((copy) => copy.from === null)) {
        expect(
          isIgnored(required.path),
          `.dockerignore excludes ${required.path}, so the Dockerfile's COPY can't ship it ` +
            `(${required.why})`,
        ).toBe(false)
      }
    }
  })

  it('reads .dockerignore the way Docker does, so the guard above means something', () => {
    // Root-only `*.md`, its negations, a directory pattern, and `**`.
    expect(isIgnored('README.md')).toBe(true)
    expect(isIgnored('TERMS.md')).toBe(false)
    expect(isIgnored('scripts/install/README.md')).toBe(false)
    expect(isIgnored('docs/docker.md')).toBe(true)
    expect(isIgnored('apps/web/dist/index.html')).toBe(true)
    expect(isIgnored('scripts/install/install.sh')).toBe(false)
  })
})

describe('the hub serves the install assets', () => {
  it('serves each asset exactly as it sits in the repo, and nothing else from that directory', async () => {
    const db = await createTestDb()
    // No SPA in this app, so an unregistered path is a plain 404 rather than
    // the index.html fallback. That's what lets the closed list be asserted.
    const savedWebDist = process.env.WEB_DIST
    delete process.env.WEB_DIST
    const app = buildApp(db)
    if (savedWebDist !== undefined) process.env.WEB_DIST = savedWebDist

    try {
      await app.ready()
      expect(INSTALL_ASSETS.length).toBeGreaterThan(0)
      for (const asset of INSTALL_ASSETS) {
        const response = await app.inject({ method: 'GET', url: asset.route })
        expect(response.statusCode, asset.route).toBe(200)
        expect(response.headers['content-type'], asset.route).toContain('text/plain')
        expect(response.headers['cache-control'], asset.route).toBe('no-cache')
        // Byte for byte. A route answering 200 with a stub, a truncated
        // script or the SPA shell would pass a status check and still leave
        // someone piping nonsense into bash.
        expect(response.body, asset.route).toBe(readRepo(`scripts/install/${asset.file}`))
        expect(response.body.length, asset.route).toBeGreaterThan(200)
      }

      // The list is closed. windows-task.ps1 in particular stays unserved:
      // install.ps1 clones the source and points its Scheduled Tasks into
      // that checkout, so nothing could consume a served copy.
      for (const url of [
        '/install/windows-task.ps1',
        '/install/README.md',
        '/install/install.sh',
        '/scripts/install/install.sh',
        '/install/%2e%2e%2fpackage.json',
        '/install/..%2f..%2fpackage.json',
        '/windows-task.ps1',
      ]) {
        const response = await app.inject({ method: 'GET', url })
        expect(response.statusCode, url).toBe(404)
        if (url.startsWith('/install/')) {
          // Plain text, never the SPA shell: see the wildcard in app.ts.
          expect(response.headers['content-type'], url).toContain('text/plain')
          expect(response.body, url).toContain('install asset not available')
        }
        expect(response.body, url).not.toContain('Logon-scheduled launcher')
        expect(response.body, url).not.toContain('"workspaces"')
      }
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('keeps those answers when the SPA fallback is in play, as it is in the image', async () => {
    const root = await mkdtemp(join(tmpdir(), 'overseeker-web-dist-'))
    const db = await createTestDb()
    writeFileSync(join(root, 'index.html'), '<!doctype html><title>Overseeker</title>')
    const savedWebDist = process.env.WEB_DIST
    process.env.WEB_DIST = root
    const app = buildApp(db)
    if (savedWebDist === undefined) delete process.env.WEB_DIST
    else process.env.WEB_DIST = savedWebDist

    try {
      await app.ready()
      // Client routes still get the shell...
      const spa = await app.inject({ method: 'GET', url: '/chat/42' })
      expect(spa.statusCode).toBe(200)
      expect(spa.body).toContain('<title>Overseeker</title>')
      // ...while install paths never do, present or not. This is the shape
      // the container actually runs in, and the old hub's HTML-with-a-200
      // answer is exactly what the installer has to defend itself against.
      const template = await app.inject({ method: 'GET', url: '/install/systemd.service.template' })
      expect(template.statusCode).toBe(200)
      expect(template.body).toBe(readRepo('scripts/install/systemd.service.template'))
      for (const url of [
        '/install/windows-task.ps1',
        '/install/nope.template',
        '/assets/index-stale-hash.js',
        '/assets/index-stale-hash.css',
        '/icons/missing-icon.png',
        '/sw.js',
        '/manifest.webmanifest',
      ]) {
        const response = await app.inject({ method: 'GET', url })
        expect(response.statusCode, url).toBe(404)
        expect(response.body, url).not.toContain('<title>')
      }
    } finally {
      await app.close()
      await db.close()
      await rm(root, { recursive: true, force: true })
    }
  })
})

/**
 * The installer's side of the bargain, run for real against a fake hub.
 *
 * The script is copied somewhere with no templates beside it, which is the
 * shape a piped install has, and `gh` is a stub on PATH so "this machine has
 * no GitHub credentials" is a fact of the test rather than a hope about
 * whoever's laptop is running it.
 */
describe.skipIf(process.platform === 'win32')('install.sh gets its templates from the hub', () => {
  const servers: Server[] = []
  const temporary: string[] = []

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    )
    await Promise.all(temporary.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
  })

  async function fakeHub(
    respond: (path: string) => { status: number; body: string; headers?: Record<string, string> },
  ): Promise<{ url: string; hits: string[] }> {
    const hits: string[] = []
    const server = createServer((request, response) => {
      hits.push(request.url ?? '')
      const { status, body, headers } = respond(request.url ?? '')
      response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', ...headers })
      response.end(body)
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits }
  }

  /** A hub that serves the real templates, the way the routes above do. */
  function servingHub(mutate?: (file: string, body: string) => string) {
    return fakeHub((path) => {
      const file = path.replace('/install/', '')
      if (path.startsWith('/install/') && ['launchd.plist.template', 'systemd.service.template'].includes(file)) {
        const body = readRepo(`scripts/install/${file}`)
        return { status: 200, body: mutate ? mutate(file, body) : body }
      }
      return { status: 404, body: 'not found\n' }
    })
  }

  async function runEnsureTemplates(options: {
    hubUrl?: string
    dryRun?: boolean
    gh?: 'unauthed' | 'authed'
    /** Templates beside the script, from an older version of it. */
    staleLocalTemplates?: boolean
  }): Promise<{ code: number; stdout: string; stderr: string; templateDir: string }> {
    const root = await mkdtemp(join(tmpdir(), 'overseeker-install-templates-'))
    temporary.push(root)
    const isolated = join(root, 'downloaded')
    const bin = join(root, 'bin')
    mkdirSync(isolated, { recursive: true })
    mkdirSync(bin, { recursive: true })
    copyFileSync(join(REPO_ROOT, 'scripts/install/install.sh'), join(isolated, 'install.sh'))
    if (options.staleLocalTemplates) {
      for (const file of ['launchd.plist.template', 'systemd.service.template']) {
        writeFileSync(
          join(isolated, file),
          readRepo(`scripts/install/${file}`).replace(/__ENVIRONMENT_(LINES|VARIABLES)__/g, ''),
        )
      }
    }

    const gh =
      options.gh === 'authed'
        ? [
            '#!/bin/sh',
            'if [ "$1" = auth ]; then exit 0; fi',
            'if [ "$1" = api ]; then',
            '  case "$2" in',
            '    repos/hzumbru1/overseeker/contents/scripts/install/launchd.plist.template) cat "$REAL_INSTALL_DIR/launchd.plist.template" ;;',
            '    repos/hzumbru1/overseeker/contents/scripts/install/systemd.service.template) cat "$REAL_INSTALL_DIR/systemd.service.template" ;;',
            '    *) exit 1 ;;',
            '  esac',
            '  exit 0',
            'fi',
            'exit 1',
            '',
          ].join('\n')
        : '#!/bin/sh\nexit 1\n'
    writeFileSync(join(bin, 'gh'), gh)
    chmodSync(join(bin, 'gh'), 0o755)

    const driver = [
      'source "$INSTALL_COPY"',
      'TMP_DIR="$TEST_ROOT/tmp"',
      'mkdir -p "$TMP_DIR"',
      'APP_DIR="$TEST_ROOT/no-checkout"',
      'PAIR_HUB_URL="$TEST_HUB_URL"',
      'DRY_RUN="$TEST_DRY_RUN"',
      'ensure_templates',
      'printf "RESULT available=%s dir=%s\\n" "$TEMPLATES_AVAILABLE" "$TEMPLATE_DIR"',
    ].join('\n')

    try {
      const { stdout, stderr } = await execFileAsync('bash', ['-c', driver], {
        cwd: root,
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ''}`,
          INSTALL_COPY: join(isolated, 'install.sh'),
          TEST_ROOT: root,
          // Not HUB_URL: the installer defines that name itself and sourcing it would wipe this.
          TEST_HUB_URL: options.hubUrl ?? '',
          TEST_DRY_RUN: options.dryRun ? '1' : '0',
          REAL_INSTALL_DIR: join(REPO_ROOT, 'scripts/install'),
          NO_COLOR: '1',
        },
      })
      return { code: 0, stdout, stderr, templateDir: join(root, 'tmp/templates') }
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; stderr?: string }
      return {
        code: failure.code ?? 1,
        stdout: failure.stdout ?? '',
        stderr: failure.stderr ?? '',
        templateDir: join(root, 'tmp/templates'),
      }
    }
  }

  it('pairs a bare machine from the hub alone, with no gh to fall back on', async () => {
    const hub = await servingHub()
    const result = await runEnsureTemplates({ hubUrl: hub.url, gh: 'unauthed' })

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain(`service templates: fetched from ${hub.url}`)
    expect(result.stdout).toContain('RESULT available=1')
    expect(hub.hits.sort()).toEqual([
      '/install/launchd.plist.template',
      '/install/systemd.service.template',
    ])
    for (const file of ['launchd.plist.template', 'systemd.service.template']) {
      expect(readFileSync(join(result.templateDir, file), 'utf8')).toBe(
        readRepo(`scripts/install/${file}`),
      )
    }
  })

  it.each([
    ['an older hub answering with its web page', '<!doctype html><html><head><title>Overseeker</title></head><body><div id="root"></div></body></html>'],
    ['an empty body', ''],
    ['a proxy error page', '<html><body><h1>502 Bad Gateway</h1></body></html>'],
  ])('refuses %s instead of installing it as a service', async (_label, body) => {
    const hub = await fakeHub(() => ({ status: 200, body }))
    const result = await runEnsureTemplates({ hubUrl: hub.url, gh: 'unauthed' })

    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain("isn't a service template")
    expect(result.stderr).toContain('Update the hub')
    expect(result.stdout).not.toContain('RESULT available=1')
  })

  it('falls back to an authenticated gh when the hub is too old to serve them', async () => {
    const hub = await fakeHub(() => ({ status: 404, body: 'not found\n' }))
    const result = await runEnsureTemplates({ hubUrl: hub.url, gh: 'authed' })

    expect(result.code, result.stderr).toBe(0)
    expect(result.stderr).toContain("didn't serve launchd.plist.template")
    expect(result.stdout).toContain('service templates: fetched from hzumbru1/overseeker')
    expect(readFileSync(join(result.templateDir, 'systemd.service.template'), 'utf8')).toBe(
      readRepo('scripts/install/systemd.service.template'),
    )
  })

  it('says what to do when neither the hub nor gh can help', async () => {
    const hub = await fakeHub(() => ({ status: 404, body: 'not found\n' }))
    const result = await runEnsureTemplates({ hubUrl: hub.url, gh: 'unauthed' })

    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain(hub.url)
    expect(result.stderr).toContain('no authenticated gh')
    expect(result.stderr).toContain('re-running is safe')
  })

  it('points at --hub when nobody named one', async () => {
    const result = await runEnsureTemplates({ gh: 'unauthed' })
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('Re-run with --hub')
  })

  it('touches no network in a dry run, and says where a real run would go', async () => {
    const hub = await servingHub()
    const result = await runEnsureTemplates({ hubUrl: hub.url, dryRun: true, gh: 'unauthed' })

    expect(result.code, result.stderr).toBe(0)
    expect(hub.hits).toEqual([])
    expect(result.stdout).toContain(`[dry-run] fetch launchd.plist.template and systemd.service.template from ${hub.url}/install/`)
    // Unavailable on purpose: the renderers read that as "describe the file
    // you would have written", which is how the gh dry run already behaved.
    expect(result.stdout).toContain('RESULT available=0')
  })

  it('actually runs when it arrives on stdin, which is how the wizard delivers it', async () => {
    const hub = await servingHub()
    const root = await mkdtemp(join(tmpdir(), 'overseeker-install-piped-'))
    temporary.push(root)
    const home = join(root, 'home')
    const bin = join(root, 'bin')
    mkdirSync(home, { recursive: true })
    mkdirSync(bin, { recursive: true })
    // No GitHub credentials on this machine, and no checkout either.
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 1\n')
    chmodSync(join(bin, 'gh'), 0o755)

    // A real pipe rather than execFile's `input`, which leaves macOS's
    // bash 3.2 waiting on stdin long after the installer has finished.
    const { stdout, stderr } = await execFileAsync(
      'sh',
      [
        '-c',
        'cat "$INSTALL_SH" | exec bash -s -- "$@"',
        'sh',
        '--mode',
        'node',
        '--hub',
        hub.url,
        '--pair-code',
        'TESTCODE',
        '--terminal-bind',
        '127.0.0.1',
        '--dry-run',
        '--prefix',
        join(root, 'prefix'),
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          HOME: home,
          PATH: `${bin}:${process.env.PATH ?? ''}`,
          NO_COLOR: '1',
          INSTALL_SH: join(REPO_ROOT, 'scripts/install/install.sh'),
        },
      },
    )

    // The bug this catches printed nothing and exited 0, so empty output is
    // the failure, not a detail.
    expect(stdout.length, stderr).toBeGreaterThan(500)
    expect(stdout).toContain(`[dry-run] fetch launchd.plist.template and systemd.service.template from ${hub.url}/install/`)
    expect(stdout).toContain('from a fetched service template')
    expect(stdout).toContain(`[dry-run] POST ${hub.url}/api/pair/claim`)
    expect(hub.hits).toEqual([])
  })

  it('still only defines functions when somebody sources it', async () => {
    const { stdout } = await execFileAsync('bash', [
      '-c',
      'source "$1"; echo sourced-only',
      '_',
      join(REPO_ROOT, 'scripts/install/install.sh'),
    ])
    expect(stdout.trim()).toBe('sourced-only')
  })

  it('keeps the templates, the renderers and the validator saying the same thing', () => {
    const script = readRepo('scripts/install/install.sh')
    const placeholders = (text: string) =>
      [...new Set(text.match(/__[A-Za-z0-9_]+__/g) ?? [])].sort()
    const expected = [...script.matchAll(/tl_expected="([^"]+)"/g)].map((match) =>
      (match[1] as string).split(' ').sort(),
    )
    expect(expected).toHaveLength(2)

    const cases = [
      { file: 'launchd.plist.template', renderer: 'render_launchd_plist', list: expected[0] },
      { file: 'systemd.service.template', renderer: 'render_systemd_unit', list: expected[1] },
    ]
    for (const { file, renderer, list } of cases) {
      const start = script.indexOf(`${renderer}() {`)
      expect(start, renderer).toBeGreaterThan(-1)
      const body = script.slice(start, script.indexOf('\n}\n', start))
      // What the renderer actually substitutes, which is the set that has to
      // match both the template in the repo and the list the validator
      // enforces. Adding a placeholder to one of the three and not the
      // others is exactly how a service ends up with no environment.
      const substituted = [
        ...new Set([...body.matchAll(/\/\/(__[A-Za-z0-9_]+__)\//g)].map((m) => m[1] as string)),
      ].sort()
      expect(substituted, `${renderer} substitutions`).toEqual(placeholders(readRepo(`scripts/install/${file}`)))
      expect(list, `${file} validator list`).toEqual(substituted)
    }
  })

  it.each([
    [
      'a template missing the environment',
      (file: string, body: string) =>
        file === 'systemd.service.template' ? body.replace('__ENVIRONMENT_LINES__\n', '') : body,
      'missing: __ENVIRONMENT_LINES__',
    ],
    [
      'a template missing its log path and working directory',
      (file: string, body: string) =>
        file === 'launchd.plist.template'
          ? body.replaceAll('__LOG_PATH__', '/tmp/x.log').replace('__WORKING_DIRECTORY__', '/tmp')
          : body,
      'missing: __LOG_PATH__ __WORKING_DIRECTORY__',
    ],
    [
      'a newer template this installer has never heard of',
      (file: string, body: string) =>
        file === 'systemd.service.template' ? `${body}ExecStartPre=__FUTURE_THING__\n` : body,
      "this installer doesn't know: __FUTURE_THING__",
    ],
  ])('refuses %s before anything downloads', async (_label, mutate, reason) => {
    const hub = await servingHub(mutate as (file: string, body: string) => string)
    const result = await runEnsureTemplates({ hubUrl: hub.url, gh: 'unauthed' })

    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain(reason)
    expect(result.stderr).toContain('Nothing was downloaded')
    expect(result.stdout).not.toContain('RESULT available=1')
  })

  it('does not trust stale templates just because they are on disk', async () => {
    const hub = await servingHub()
    const result = await runEnsureTemplates({
      hubUrl: hub.url,
      gh: 'unauthed',
      staleLocalTemplates: true,
    })

    // It says what it found, then heals itself from the hub rather than
    // installing a service with no environment in it.
    expect(result.code, result.stderr).toBe(0)
    expect(result.stderr).toContain("don't match this installer")
    expect(result.stdout).toContain(`service templates: fetched from ${hub.url}`)
    expect(readFileSync(join(result.templateDir, 'systemd.service.template'), 'utf8')).toContain(
      '__ENVIRONMENT_LINES__',
    )
  })

  it('will not follow a redirect to another origin for a template', async () => {
    const elsewhere = await servingHub()
    const hub = await fakeHub((path) => ({
      status: 302,
      body: 'elsewhere\n',
      headers: { location: `${elsewhere.url}${path}` },
    }))
    const result = await runEnsureTemplates({ hubUrl: hub.url, gh: 'unauthed' })

    expect(result.code).not.toBe(0)
    expect(elsewhere.hits).toEqual([])
    expect(result.stderr).toContain("a redirect isn't followed")
  })

  it.each([
    ['credentials', 'https://demo:hunter2-secret@hub.example.test', 'must not contain credentials'],
    ['a query string', 'https://hub.example.test/?token=hunter2-secret', 'base URL only'],
    ['a fragment', 'https://hub.example.test/#hunter2-secret', 'base URL only'],
  ])('refuses a --hub URL carrying %s, without echoing it', async (_label, url, reason) => {
    const result = await execFileAsync(
      'bash',
      [join(REPO_ROOT, 'scripts/install/install.sh'), '--mode', 'node', '--hub', url, '--dry-run'],
      { env: { ...process.env, NO_COLOR: '1' } },
    ).then(
      ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
      (error: { code?: number; stdout?: string; stderr?: string }) => ({
        code: error.code ?? 1,
        stdout: error.stdout ?? '',
        stderr: error.stderr ?? '',
      }),
    )

    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain(reason)
    expect(`${result.stdout}${result.stderr}`).not.toContain('hunter2-secret')
  })
})
