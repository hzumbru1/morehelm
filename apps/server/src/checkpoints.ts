/**
 * Checkpoints: per-run snapshots of a conversation's working directory
 * that let a user rewind a run's file changes (see docs/checkpoints.md).
 *
 * Capture is observation-based. The hub sees an agent's file changes
 * before they are applied — ACP reports `tool_call` updates and
 * `session/request_permission` requests ahead of execution — so when the
 * chat routes observe an `edit` / `write` / `patch` tool call they hand
 * it to a {@link CheckpointTracker}, which reads the target file's
 * current content (its pre-image) through the device's file access —
 * the Open Terminal files API, or, for a local device, the hub's own
 * filesystem jailed to the run's working directory — and records it
 * hub-side. Changes that never pass
 * an observation point (a shell command writing files directly) are
 * only visible afterwards, through a post-run git-status reconciliation
 * that records them honestly as uncheckpointed: their names are known,
 * but no pre-image exists, so a rewind reports them as not restored
 * instead of pretending otherwise.
 *
 * A checkpoint must never break a run: every capture failure degrades
 * to an uncheckpointed entry (name + reason), and the persistence and
 * rewind helpers are the only throwing paths (tenancy 404s, plus the
 * rewind's 409 for an unfinished checkpoint).
 */
import { execFile } from 'node:child_process'
import type { Dirent, Stats } from 'node:fs'
import { mkdir, readFile, readdir, realpath, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, posix, resolve, sep } from 'node:path'
import { TextDecoder, promisify } from 'node:util'
import type {
  CheckpointFileKind,
  CheckpointFileEntry,
  ConversationCheckpoint,
  GitFileStatus,
  GitStatus,
  ReplyChange,
  RewindResult,
  UndoResult,
} from '@morehelm/shared'
import type { Db } from './db.js'
import { newId, nowIso, withTransaction } from './db.js'
import { ConflictError, NotFoundError } from './tenancy.js'
import { loadDeviceForUse } from './device-access.js'
import {
  deleteOpenTerminalFile,
  getOpenTerminalGitStatus,
  listOpenTerminalFiles,
  parseOpenTerminalConfig,
  readOpenTerminalFile,
  writeOpenTerminalFile,
  OpenTerminalRequestError,
  type OpenTerminalConfig,
} from './device/open-terminal.js'
import { listMessageRows, type ConversationRow } from './routes/conversations.js'
import { withConversationWorkHold } from './conversation-cold-archive.js'
import { buildGitChildEnv } from './device/git-local.js'

/* ------------------------------------------------------------------ caps */

/** Largest single file whose pre-image is stored (256 KiB of UTF-8). */
export const MAX_PREIMAGE_BYTES_PER_FILE = 256 * 1024
/** Largest total of pre-images stored for one checkpoint (2 MiB). */
export const MAX_PREIMAGE_BYTES_PER_CHECKPOINT = 2 * 1024 * 1024
/** Most files one checkpoint records; further files are counted, not stored. */
export const MAX_FILES_PER_CHECKPOINT = 200

export interface CheckpointCaps {
  perFileBytes: number
  totalBytes: number
  maxFiles: number
}

export const DEFAULT_CHECKPOINT_CAPS: CheckpointCaps = {
  perFileBytes: MAX_PREIMAGE_BYTES_PER_FILE,
  totalBytes: MAX_PREIMAGE_BYTES_PER_CHECKPOINT,
  maxFiles: MAX_FILES_PER_CHECKPOINT,
}

/* --------------------------------------------------------- file access */

/** Outcome of reading one file for a pre-image. */
export type CheckpointRead =
  | { status: 'ok'; content: string }
  | { status: 'missing' }
  | { status: 'unreadable'; reason: string }

/**
 * The device file operations checkpoints need. `open-terminal` devices
 * are backed by the Open Terminal files API and `local` devices by the
 * hub's own filesystem (see {@link localCheckpointAccess}); any other
 * device yields `null` from {@link buildCheckpointAccess}, and its
 * runs' changes are recorded as uncheckpointed.
 */
/** One entry of a directory listing, for the run-start snapshot walk. */
export interface CheckpointListEntry {
  path: string
  isDirectory: boolean
  /** Byte size when the device reports it. */
  size?: number
}

export interface CheckpointFileAccess {
  read(path: string): Promise<CheckpointRead>
  write(path: string, content: string): Promise<void>
  /** Delete a file; resolving (even when already gone) means success. */
  remove(path: string): Promise<void>
  /** Git status of `root`, or null when unavailable / not a repo view. */
  gitStatus(root: string): Promise<GitStatus | null>
  /**
   * List one directory (not recursive), or null when listing is
   * unavailable. Optional: only the run-start snapshot needs it.
   */
  list?(path: string): Promise<CheckpointListEntry[] | null>
  /**
   * The workspace root this access is confined to, when it has one
   * fixed root (a local device's access is jailed to its workspace:
   * the conversation's working directory, or the hub's working
   * directory when the conversation carries none). The chat routes
   * use it as the tracker/snapshot root for conversations that carry
   * no cwd of their own.
   */
  readonly root?: string
}

/** Why a change could not be checkpointed on a device without a files API. */
export const NO_FILES_API_REASON =
  'the conversation device does not expose a files API, so no pre-image could be read'

/** Why a git-reconciled change has no pre-image. */
export const POSTHOC_REASON =
  'changed outside the observed edit/write/patch tool calls (for example by a shell command); no pre-image was captured'

/** {@link CheckpointFileAccess} backed by an Open Terminal device. */
export function openTerminalCheckpointAccess(config: OpenTerminalConfig): CheckpointFileAccess {
  return {
    async read(path: string): Promise<CheckpointRead> {
      try {
        const file = await readOpenTerminalFile(config, path)
        if (file.truncated) {
          return { status: 'unreadable', reason: 'the file is larger than the device read limit' }
        }
        return { status: 'ok', content: file.content }
      } catch (err) {
        if (err instanceof OpenTerminalRequestError) {
          if (err.kind === 'not_found') return { status: 'missing' }
          if (err.kind === 'too_large') {
            return { status: 'unreadable', reason: 'the file is larger than the device read limit' }
          }
          if (err.kind === 'bad_request') {
            return { status: 'unreadable', reason: 'the file is not a UTF-8 text file' }
          }
        }
        return { status: 'unreadable', reason: 'the pre-image could not be read from the device' }
      }
    },
    async write(path: string, content: string): Promise<void> {
      await writeOpenTerminalFile(config, path, content)
    },
    async remove(path: string): Promise<void> {
      // A 404 (already gone) is success for a rewind: the file the run
      // created is absent either way.
      await deleteOpenTerminalFile(config, path)
    },
    async gitStatus(root: string): Promise<GitStatus | null> {
      try {
        return await getOpenTerminalGitStatus(config, root)
      } catch {
        return null
      }
    },
    async list(path: string): Promise<CheckpointListEntry[] | null> {
      try {
        const listing = await listOpenTerminalFiles(config, path)
        return listing.entries.map((entry) => ({
          path: entry.path,
          isDirectory: entry.type === 'directory',
          ...(entry.size !== undefined ? { size: entry.size } : {}),
        }))
      } catch {
        return null
      }
    },
  }
}

/* ---------------------------------------------------- local file access */

/**
 * Largest file the local access reads into memory (1 MiB), mirroring
 * Open Terminal's read-endpoint limit so both implementations degrade
 * identically: a larger file reads as `unreadable` here, and anything
 * over the tracker's per-file cap is rejected there.
 */
const LOCAL_READ_LIMIT_BYTES = 1024 * 1024

/** Why a path was refused by the local access's jail. */
const LOCAL_JAIL_REASON = 'the path is outside the conversation working directory'

const execFileAsync = promisify(execFile)
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function isWithinRoot(root: string, path: string): boolean {
  if (path === root) return true
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  return path.startsWith(prefix)
}

function isEnoent(err: unknown): boolean {
  return (
    err !== null &&
    typeof err === 'object' &&
    (err as { code?: unknown }).code === 'ENOENT'
  )
}

/**
 * {@link CheckpointFileAccess} backed by the hub's own filesystem, for
 * `local` devices: their runs execute in the hub process itself, in
 * the conversation's working directory when it carries one (see
 * routes/conversations.ts) and in the hub's working directory
 * otherwise, so that directory is the workspace and this access is
 * jailed to it.
 *
 * The jail is enforced on every operation, twice over: the resolved
 * path must sit under the root lexically, and the deepest existing
 * ancestor's real path must sit under the root's real path — so `..`
 * segments and symlinks cannot smuggle an operation outside. (The
 * check and the operation are not atomic; a same-account process
 * racing symlink swaps is outside the hub's threat model, as it is
 * for the agent itself, which runs under the same account.)
 */
export function localCheckpointAccess(root: string): CheckpointFileAccess {
  const jailRoot = resolve(root)
  let realRootPromise: Promise<string> | null = null
  const realRoot = (): Promise<string> =>
    (realRootPromise ??= realpath(jailRoot).catch(() => jailRoot))

  /**
   * The real path `abs` resolves to: the deepest existing ancestor's
   * real path with any missing tail re-appended verbatim.
   */
  async function existingRealPath(abs: string): Promise<string> {
    let current = abs
    const tail: string[] = []
    for (;;) {
      try {
        const real = await realpath(current)
        return tail.length > 0 ? join(real, ...tail.reverse()) : real
      } catch {
        const parent = dirname(current)
        if (parent === current) return abs
        tail.push(basename(current))
        current = parent
      }
    }
  }

  /**
   * Resolve `path` against the jail root and prove it stays inside;
   * throws (with the jail reason) when it does not.
   */
  async function jailPath(path: string): Promise<string> {
    const abs = resolve(jailRoot, path)
    if (!isWithinRoot(jailRoot, abs)) throw new Error(LOCAL_JAIL_REASON)
    const real = await existingRealPath(abs)
    if (!isWithinRoot(await realRoot(), real)) throw new Error(LOCAL_JAIL_REASON)
    return abs
  }

  return {
    root: jailRoot,

    async read(path: string): Promise<CheckpointRead> {
      let abs: string
      try {
        abs = await jailPath(path)
      } catch {
        return { status: 'unreadable', reason: LOCAL_JAIL_REASON }
      }
      let stats: Stats
      try {
        stats = await stat(abs)
      } catch (err) {
        if (isEnoent(err)) return { status: 'missing' }
        return { status: 'unreadable', reason: 'the pre-image could not be read' }
      }
      if (stats.isDirectory()) {
        return { status: 'unreadable', reason: 'the path is a directory, not a text file' }
      }
      if (stats.size > LOCAL_READ_LIMIT_BYTES) {
        return { status: 'unreadable', reason: 'the file is larger than the device read limit' }
      }
      let buffer: Buffer
      try {
        buffer = await readFile(abs)
      } catch (err) {
        if (isEnoent(err)) return { status: 'missing' }
        return { status: 'unreadable', reason: 'the pre-image could not be read' }
      }
      if (buffer.byteLength > LOCAL_READ_LIMIT_BYTES) {
        return { status: 'unreadable', reason: 'the file is larger than the device read limit' }
      }
      try {
        return { status: 'ok', content: utf8Decoder.decode(buffer) }
      } catch {
        return { status: 'unreadable', reason: 'the file is not a UTF-8 text file' }
      }
    },

    async write(path: string, content: string): Promise<void> {
      const abs = await jailPath(path)
      // Resurrecting a file whose parent directory the run removed is
      // part of restoring it, so missing parents are recreated.
      await mkdir(dirname(abs), { recursive: true })
      await writeFile(abs, content, 'utf8')
    },

    async remove(path: string): Promise<void> {
      const abs = await jailPath(path)
      try {
        await unlink(abs)
      } catch (err) {
        // Already gone is success, exactly as for the OT delete.
        if (!isEnoent(err)) throw err
      }
    },

    async gitStatus(root: string): Promise<GitStatus | null> {
      let abs: string
      try {
        abs = await jailPath(root)
      } catch {
        return null
      }
      let top: string
      try {
        const { stdout } = await execFileAsync(
          'git',
          ['-C', abs, 'rev-parse', '--show-toplevel'],
          { timeout: 10_000, maxBuffer: 1024 * 1024, env: buildGitChildEnv(process.env,'read') },
        )
        top = String(stdout).trim()
        if (!top) return null
      } catch (err) {
        // A missing git binary means git status is unavailable; any
        // other failure here means the directory is not a work tree.
        if ((err as { code?: unknown }).code === 'ENOENT') return null
        return { isRepo: false, branch: '', upstream: '', ahead: 0, behind: 0, files: [] }
      }
      try {
        const { stdout } = await execFileAsync(
          'git',
          ['-C', abs, 'status', '--porcelain=v1', '-z', '--branch'],
          { timeout: 10_000, maxBuffer: 16 * 1024 * 1024, env: buildGitChildEnv(process.env,'read') },
        )
        return parseLocalGitStatus(top, String(stdout))
      } catch {
        return null
      }
    },

    async list(path: string): Promise<CheckpointListEntry[] | null> {
      let abs: string
      try {
        abs = await jailPath(path)
      } catch {
        return null
      }
      let dirents: Dirent[]
      try {
        dirents = await readdir(abs, { withFileTypes: true })
      } catch {
        return null
      }
      const entries: CheckpointListEntry[] = []
      for (const dirent of dirents) {
        const full = join(abs, dirent.name)
        if (dirent.isDirectory()) {
          entries.push({ path: full, isDirectory: true })
          continue
        }
        let size: number | undefined
        try {
          size = (await stat(full)).size
        } catch {
          size = undefined
        }
        entries.push({
          path: full,
          isDirectory: false,
          ...(size !== undefined ? { size } : {}),
        })
      }
      return entries
    },
  }
}

/**
 * Parse `git status --porcelain=v1 -z --branch` output into the shared
 * GitStatus shape. The status strings are the vocabulary the
 * checkpoint reconciliation compares ('untracked' / 'added' /
 * 'deleted', anything else treated as modified), mirroring what the
 * Open Terminal git endpoint reports; addition/deletion counts are
 * not part of porcelain output and stay 0.
 */
function parseLocalGitStatus(root: string, stdout: string): GitStatus {
  const files: GitFileStatus[] = []
  let branch = ''
  let upstream = ''
  let ahead = 0
  let behind = 0
  const tokens = stdout.split('\0')
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] as string
    if (!token) continue
    if (token.startsWith('## ')) {
      const header = token.slice(3)
      const counts = / \[(.+)\]$/.exec(header)
      const branchPart = counts ? header.slice(0, counts.index) : header
      const [name, up] = branchPart.split('...')
      branch = name?.startsWith('No commits yet on ')
        ? name.slice('No commits yet on '.length)
        : name === 'HEAD (no branch)'
          ? ''
          : (name ?? '')
      upstream = up ?? ''
      if (counts) {
        const aheadMatch = /ahead (\d+)/.exec(counts[1] as string)
        const behindMatch = /behind (\d+)/.exec(counts[1] as string)
        ahead = aheadMatch ? Number(aheadMatch[1]) : 0
        behind = behindMatch ? Number(behindMatch[1]) : 0
      }
      continue
    }
    const x = token.charAt(0)
    const y = token.charAt(1)
    const path = token.slice(3)
    if (!path) continue
    // A rename/copy entry is followed by a second token holding the
    // source path; the entry itself describes the destination.
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i += 1
    let status = 'modified'
    if (x === '?' && y === '?') status = 'untracked'
    else if (x === 'A' || y === 'A') status = 'added'
    else if (x === 'D' || y === 'D') status = 'deleted'
    files.push({
      path,
      status,
      staged: x !== ' ' && x !== '?' && x !== '!',
      unstaged: y !== ' ' && y !== '?',
      additions: 0,
      deletions: 0,
    })
  }
  return { isRepo: true, branch, upstream, ahead, behind, root, files }
}

/**
 * Resolve a conversation's device (org-scoped) to its checkpoint file
 * access. Throws NotFoundError for an unknown/foreign device; returns
 * null when the device has no usable files API (an open-terminal
 * device without a stored base URL, or a device kind checkpoints do
 * not support).
 *
 * `cwd` is a working directory: for a local device it is the root the
 * hub-filesystem access is jailed to, because that is the directory
 * the run executes (or executed) in. Callers must pass the cwd of the
 * run whose files they are touching — capture passes the
 * conversation's current cwd, rewind passes each checkpoint's stored
 * capture-time cwd — or the jail root and the run's workspace disagree
 * and every operation silently degrades to uncheckpointed /
 * not-restored. A null cwd keeps the hub's working directory.
 */
export async function buildCheckpointAccess(
  db: Db,
  orgId: string,
  deviceId: string,
  ownerUserId: string,
  cwd?: string | null,
): Promise<CheckpointFileAccess | null> {
  // Per-user device isolation (with active full-use grant support): the
  // actor is a REQUIRED parameter (run start and rewind both pass the
  // conversation's creator), someone else's device without a grant is 404,
  // a read-only grant is 403, and a disconnected device is 409.
  const row = await loadDeviceForUse(db, orgId, ownerUserId, deviceId, 'full')
  if (row.kind === 'local') {
    // A local device's runs execute in the hub process itself — in the
    // conversation's working directory when it carries one, the hub's
    // working directory otherwise — so the hub's own filesystem, jailed
    // to that directory, is the device's files API.
    return localCheckpointAccess(cwd ?? process.cwd())
  }
  if (row.kind !== 'open-terminal') return null
  const config = parseOpenTerminalConfig(row.config_json)
  if (!config) return null
  return openTerminalCheckpointAccess(config)
}

/* ------------------------------------------------------------ path utils */

/**
 * Remove complete leading `./` / `../` segments from a relative tool
 * path, repeatedly (a bare `.` / `..` as the whole path counts too).
 * The strip is segment-aware on purpose: eating leading `.` characters
 * blindly would mangle real filenames — `.env` must stay `.env`, never
 * become `env` — because the resolved path is the one capture reads
 * and rewind restores or deletes.
 */
function stripLeadingDotSegments(path: string): string {
  let rest = path
  for (;;) {
    if (rest.startsWith('./') || rest.startsWith('.\\')) rest = rest.slice(2)
    else if (rest.startsWith('../') || rest.startsWith('..\\')) rest = rest.slice(3)
    else if (rest === '.' || rest === '..') return ''
    else return rest
  }
}

/**
 * Resolve a tool-call path against the conversation's working directory,
 * mirroring the web diff view's `resolveAgentPath`: absolute paths pass
 * through, relative ones join onto `cwd` with any leading `./` / `../`
 * segments stripped (so a tool path cannot climb out of the workspace),
 * and a missing cwd leaves the path as the device would see it.
 */
export function resolveCheckpointPath(cwd: string | null | undefined, rawPath: string): string {
  if (rawPath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(rawPath)) return rawPath
  if (!cwd) return rawPath
  return `${cwd.replace(/[\\/]+$/, '')}/${stripLeadingDotSegments(rawPath)}`
}

/** One file header parsed out of an OpenCode `patch` tool's patch text. */
export interface PatchPath {
  path: string
  kind: CheckpointFileKind
}

/**
 * Parse the file headers of OpenCode's patch grammar
 * (`*** Add File: …`, `*** Update File: …`, `*** Delete File: …`).
 * Anything else in the patch (hunk bodies, `*** Move to:`) is ignored:
 * a move's source is not captured by this slice (documented in
 * docs/checkpoints.md).
 */
export function parsePatchPaths(patchText: string): PatchPath[] {
  const paths: PatchPath[] = []
  for (const line of patchText.split('\n')) {
    const match = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line.trim())
    if (!match) continue
    const kind: CheckpointFileKind =
      match[1] === 'Add' ? 'created' : match[1] === 'Delete' ? 'deleted' : 'modified'
    const path = (match[2] ?? '').trim()
    if (path) paths.push({ path, kind })
  }
  return paths
}

/* --------------------------------------------------------------- tracker */

/** One file's checkpoint record (the in-memory form of a checkpoint_files row). */
export interface CheckpointEntry {
  path: string
  kind: CheckpointFileKind
  /** True/false when existence at capture time is known; null when it is not. */
  existedBefore: boolean | null
  /** Pre-image content, when captured. Never logged. */
  preimage: string | null
  /** True when a rewind can restore this file's pre-run state. */
  captured: boolean
  /** 'after' rows hold what the run left behind, not a pre-image. */
  capture: 'pre' | 'posthoc' | 'after'
  /** Why no pre-image was captured, when `captured` is false. */
  reason: string | null
}

/* ------------------------------------------------- run-start snapshot */

/** Directory-walk bounds for {@link buildCheckpointSnapshot}. */
export const SNAPSHOT_MAX_DIRECTORIES = 250
export const SNAPSHOT_MAX_ENTRIES = 5_000
export const SNAPSHOT_MAX_CONTENT_FILES = 1_000

/**
 * The working tree's state at run start, walked before the agent can
 * change anything.
 *
 * Why this exists: the observation points alone cannot guarantee a true
 * pre-image. OpenCode announces a tool call with no arguments and only
 * sends them in a later update that effectively races the tool's own
 * execution, so a pre-image read issued at observation time can (and in
 * practice does) return the file's NEW content. A snapshot taken before
 * the prompt is sent is the only race-free source; observation-time
 * reads remain the fallback for anything the snapshot does not cover.
 */
export interface CheckpointSnapshot {
  /** True when every directory under the root was listed. */
  complete: boolean
  /** Absolute path → content at run start (readable, within caps). */
  files: Map<string, string>
  /** Every file path the walk saw, including ones it could not read. */
  knownFiles: Set<string>
  /** Directory prefixes the walk deliberately did not enter (`.git`). */
  skippedPrefixes: string[]
  /** Directories whose listing was read. */
  listedDirs: Set<string>
  /** Every entry in those listings, lowercased (the disk may ignore case). */
  names: Set<string>
}

/**
 * Whether the walk proves `path` did not exist at run start: the nearest
 * listed directory above it has no entry leading to it. A path outside the
 * root, through a symlink or an unentered directory proves nothing, and
 * calling it absent would make an undo delete a file that was there.
 */
function provenAbsent(snapshot: CheckpointSnapshot, path: string): boolean {
  if (!snapshot.complete || posix.normalize(path) !== path) return false
  for (let child = path; ; ) {
    const parent = posix.dirname(child)
    if (parent === child) return false
    if (snapshot.listedDirs.has(parent)) return !snapshot.names.has(child.toLowerCase())
    child = parent
  }
}

/**
 * Walk `root` and record file contents, bounded by the checkpoint caps
 * plus the walk limits above. Never throws: any failure yields null
 * (no snapshot) or a partial snapshot, and capture falls back to
 * observation-time reads for whatever is not covered.
 */
export async function buildCheckpointSnapshot(
  access: CheckpointFileAccess,
  root: string,
  caps: CheckpointCaps = DEFAULT_CHECKPOINT_CAPS,
): Promise<CheckpointSnapshot | null> {
  if (!access.list) return null
  const files = new Map<string, string>()
  const knownFiles = new Set<string>()
  const skippedPrefixes: string[] = []
  const listedDirs = new Set<string>()
  const names = new Set<string>()
  let complete = true
  let contentBytes = 0
  let contentFiles = 0
  let entriesScanned = 0
  let directories = 0
  const queue: string[] = [root]
  try {
    while (queue.length > 0) {
      const dir = queue.shift() as string
      directories += 1
      if (directories > SNAPSHOT_MAX_DIRECTORIES) {
        complete = false
        break
      }
      const entries = await access.list(dir)
      if (!entries) {
        complete = false
        continue
      }
      // A device that names entries under another path (a resolved link) would
      // make every file here look absent, so such a listing proves nothing.
      const listed = dir.replace(/\/+$/, '')
      if (entries.every((entry) => entry.path.startsWith(`${listed}/`))) listedDirs.add(listed || '/')
      for (const entry of entries) {
        names.add(entry.path.toLowerCase())
        entriesScanned += 1
        if (entriesScanned > SNAPSHOT_MAX_ENTRIES) {
          complete = false
          break
        }
        if (entry.isDirectory) {
          if (entry.path.split('/').pop() === '.git') {
            skippedPrefixes.push(entry.path)
            continue
          }
          queue.push(entry.path)
          continue
        }
        knownFiles.add(entry.path)
        if (entry.size !== undefined && entry.size > caps.perFileBytes) continue
        if (contentFiles >= SNAPSHOT_MAX_CONTENT_FILES || contentBytes >= caps.totalBytes) continue
        const read = await access.read(entry.path)
        if (read.status === 'ok') {
          const bytes = Buffer.byteLength(read.content, 'utf8')
          if (bytes <= caps.perFileBytes && contentBytes + bytes <= caps.totalBytes) {
            files.set(entry.path, read.content)
            contentBytes += bytes
            contentFiles += 1
          }
        } else if (read.status === 'missing') {
          // Vanished mid-walk: its run-start state is unknown, not absent.
          knownFiles.delete(entry.path)
        }
      }
      if (entriesScanned > SNAPSHOT_MAX_ENTRIES) break
    }
    if (queue.length > 0) complete = false
  } catch {
    return null
  }
  return { complete, files, knownFiles, skippedPrefixes, listedDirs, names }
}

/**
 * Accumulates one run's checkpoint entries from the tool calls the hub
 * observes. The first observation of a path wins — it carries the true
 * pre-image — so the `tool.call` and the `permission.request` for the
 * same edit collapse into one entry. `observe` never throws.
 */
export class CheckpointTracker {
  private readonly entries = new Map<string, CheckpointEntry>()
  private totalPreimageBytes = 0
  private droppedFiles = 0

  private snapshotState: CheckpointSnapshot | null | undefined

  constructor(
    private readonly access: CheckpointFileAccess | null,
    private readonly cwd: string | null,
    private readonly caps: CheckpointCaps = DEFAULT_CHECKPOINT_CAPS,
    private readonly snapshotPromise?: Promise<CheckpointSnapshot | null>,
  ) {}

  private async resolveSnapshot(): Promise<CheckpointSnapshot | null> {
    if (this.snapshotState === undefined) {
      this.snapshotState = this.snapshotPromise
        ? await this.snapshotPromise.catch(() => null)
        : null
    }
    return this.snapshotState
  }

  /**
   * The pre-image for one path: the run-start snapshot when it decides
   * the question (content recorded, or — on a complete walk — proven
   * absence), otherwise a live read at observation time.
   */
  private async readPreimage(path: string): Promise<CheckpointRead> {
    const snapshot = await this.resolveSnapshot()
    if (snapshot) {
      const content = snapshot.files.get(path)
      if (content !== undefined) return { status: 'ok', content }
      if (provenAbsent(snapshot, path)) return { status: 'missing' }
    }
    return (this.access as CheckpointFileAccess).read(path)
  }

  /** Record one observed tool call (`edit` / `write` / `patch`); others are ignored. */
  async observe(toolName: string, args: unknown): Promise<void> {
    try {
      const name = toolName.trim().toLowerCase()
      if (name === 'edit' || name === 'write') {
        const raw = stringField(args, 'path', 'filePath', 'file_path', 'file')
        if (!raw) return
        await this.capturePath(resolveCheckpointPath(this.cwd, raw), 'modified')
      } else if (name === 'patch') {
        const patchText = stringField(args, 'patchText')
        if (!patchText) return
        for (const entry of parsePatchPaths(patchText)) {
          await this.capturePath(resolveCheckpointPath(this.cwd, entry.path), entry.kind)
        }
      }
    } catch {
      /* capture must never break a run */
    }
  }

  private async capturePath(path: string, intent: CheckpointFileKind): Promise<void> {
    if (this.entries.has(path)) return
    if (this.entries.size >= this.caps.maxFiles) {
      this.droppedFiles += 1
      return
    }
    if (!this.access) {
      this.entries.set(path, {
        path,
        kind: intent,
        existedBefore: null,
        preimage: null,
        captured: false,
        capture: 'pre',
        reason: NO_FILES_API_REASON,
      })
      return
    }
    const read = await this.readPreimage(path)
    if (read.status === 'missing') {
      // Proven absence is a complete pre-image: a rewind restores it by
      // deleting the file. A delete of an already-absent file is the
      // same state, so it is captured too.
      this.entries.set(path, {
        path,
        kind: intent === 'deleted' ? 'deleted' : 'created',
        existedBefore: false,
        preimage: null,
        captured: true,
        capture: 'pre',
        reason: null,
      })
      return
    }
    if (read.status === 'unreadable') {
      this.entries.set(path, {
        path,
        kind: intent,
        existedBefore: null,
        preimage: null,
        captured: false,
        capture: 'pre',
        reason: read.reason,
      })
      return
    }
    const bytes = Buffer.byteLength(read.content, 'utf8')
    if (bytes > this.caps.perFileBytes) {
      this.entries.set(path, {
        path,
        kind: intent,
        existedBefore: true,
        preimage: null,
        captured: false,
        capture: 'pre',
        reason: `the file exceeds the per-file checkpoint cap (${this.caps.perFileBytes} bytes)`,
      })
      return
    }
    if (this.totalPreimageBytes + bytes > this.caps.totalBytes) {
      this.entries.set(path, {
        path,
        kind: intent,
        existedBefore: true,
        preimage: null,
        captured: false,
        capture: 'pre',
        reason: `the checkpoint size cap (${this.caps.totalBytes} bytes of pre-images) was reached`,
      })
      return
    }
    this.totalPreimageBytes += bytes
    this.entries.set(path, {
      path,
      // A create-intent against an existing file is an overwrite.
      kind: intent === 'created' ? 'modified' : intent,
      existedBefore: true,
      preimage: read.content,
      captured: true,
      capture: 'pre',
      reason: null,
    })
  }

  /**
   * Post-run reconciliation: files whose git status changed between the
   * run's start and end snapshots, and that no observed tool call
   * recorded, changed through an unobserved path (a shell command, a
   * subprocess). They are recorded as post-hoc uncheckpointed entries —
   * the name is known, but Open Terminal offers no way to read a file's
   * pre-run content after the fact, so no pre-image exists. Files that
   * were already dirty with the same status before the run are skipped:
   * their dirt predates the run.
   */
  reconcile(before: GitStatus | null, after: GitStatus | null): void {
    if (!before || !after || !after.isRepo) return
    const root = after.root ?? before.root
    if (!root) return
    const beforeStatus = new Map<string, string>()
    for (const file of before.files) beforeStatus.set(joinRemotePath(root, file.path), file.status)
    for (const file of after.files) {
      const abs = joinRemotePath(root, file.path)
      if (this.entries.has(abs)) continue
      if (beforeStatus.get(abs) === file.status) continue
      if (this.entries.size >= this.caps.maxFiles) {
        this.droppedFiles += 1
        continue
      }
      const kind: CheckpointFileKind =
        file.status === 'deleted'
          ? 'deleted'
          : file.status === 'untracked' || file.status === 'added'
            ? 'created'
            : 'modified'
      this.entries.set(abs, {
        path: abs,
        kind,
        existedBefore: kind === 'created' ? false : null,
        preimage: null,
        captured: false,
        capture: 'posthoc',
        reason: POSTHOC_REASON,
      })
    }
  }

  /** Git status of the run's working directory, or null when unavailable. */
  async gitSnapshot(): Promise<GitStatus | null> {
    if (!this.access || !this.cwd) return null
    try {
      return await this.access.gitStatus(this.cwd)
    } catch {
      return null
    }
  }

  /**
   * {@link finalEntries} plus, per observed path, what the run left
   * behind, under the same size caps. A result that cannot be read is
   * recorded as unknown, never guessed.
   */
  async finalEntriesWithResults(): Promise<CheckpointEntry[]> {
    const entries = this.finalEntries()
    const results: CheckpointEntry[] = []
    let totalBytes = 0
    for (const entry of entries) {
      const result: CheckpointEntry = {
        path: entry.path,
        kind: entry.kind,
        existedBefore: null,
        preimage: null,
        captured: false,
        capture: 'after',
        reason: 'what the reply left in this file was not saved',
      }
      results.push(result)
      if (entry.capture !== 'pre' || !this.access || !this.entries.has(entry.path)) continue
      const read: CheckpointRead = await this.access
        .read(entry.path)
        .catch(() => ({ status: 'unreadable', reason: result.reason as string }))
      if (read.status === 'missing') {
        Object.assign(result, { existedBefore: false, captured: true, reason: null })
      } else if (read.status === 'ok') {
        result.existedBefore = true
        const bytes = Buffer.byteLength(read.content, 'utf8')
        if (bytes <= this.caps.perFileBytes && totalBytes + bytes <= this.caps.totalBytes) {
          totalBytes += bytes
          Object.assign(result, { preimage: read.content, captured: true, reason: null })
        }
      }
    }
    return [...entries, ...results]
  }

  /** Every recorded entry, plus the overflow marker when the file cap dropped any. */
  finalEntries(): CheckpointEntry[] {
    const entries = [...this.entries.values()]
    if (this.droppedFiles > 0) {
      entries.push({
        path: '(additional files)',
        kind: 'modified',
        existedBefore: null,
        preimage: null,
        captured: false,
        capture: 'pre',
        reason: `${this.droppedFiles} more changed file(s) were not recorded (checkpoint file-count cap of ${this.caps.maxFiles})`,
      })
    }
    return entries
  }
}

/* ----------------------------------------------------------- persistence */

interface CheckpointRow {
  id: string
  org_id: string
  conversation_id: string
  device_id: string
  user_message_id: string | null
  cwd: string | null
  created_at: string
  finished_at: string | null
  rewound_at: string | null
}

interface CheckpointFileRow {
  checkpoint_id: string
  path: string
  kind: string
  existed_before: number | null
  preimage_base64: string | null
  captured: number
  capture: string
  reason: string | null
}

/** Insert a run's checkpoint row (at run start); returns its id. */
export async function createCheckpointRow(
  db: Db,
  input: {
    orgId: string
    conversationId: string
    deviceId: string
    userMessageId: string | null
    cwd: string | null
    createdAt: string
  },
): Promise<string> {
  const id = newId()
  await db.run(
    `INSERT INTO checkpoints (id, org_id, conversation_id, device_id, user_message_id, cwd, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [id, input.orgId, input.conversationId, input.deviceId, input.userMessageId, input.cwd, input.createdAt],
  )
  return id
}

/** Store a finished run's entries and stamp the checkpoint finished. */
export async function saveCheckpointEntries(
  db: Db,
  checkpointId: string,
  entries: CheckpointEntry[],
): Promise<void> {
  // The whole save is one transaction: a failure (or a kill) partway
  // through the insert loop must not leave partial entries behind with
  // finished_at still NULL — such a checkpoint can never be rewound
  // (performRewind refuses unfinished checkpoints), so the run's undo
  // would be silently lost while the run itself reports success. The
  // delete-first makes the save idempotent as defence in depth:
  // finishRun's guard makes a second invocation unreachable today, but
  // a direct retry now converges to the same rows instead of
  // duplicating every entry.
  await withTransaction(db, async (tx) => {
    await tx.run('DELETE FROM checkpoint_files WHERE checkpoint_id = $1', [checkpointId])
    for (const [index, entry] of entries.entries()) {
      await tx.run(
        `INSERT INTO checkpoint_files (
           id, checkpoint_id, position, path, kind, existed_before,
           preimage_base64, captured, capture, reason, size_bytes
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          newId(),
          checkpointId,
          index,
          entry.path,
          entry.kind,
          entry.existedBefore === null ? null : entry.existedBefore ? 1 : 0,
          entry.preimage === null ? null : Buffer.from(entry.preimage, 'utf8').toString('base64'),
          entry.captured ? 1 : 0,
          entry.capture,
          entry.reason,
          entry.preimage === null ? 0 : Buffer.byteLength(entry.preimage, 'utf8'),
        ],
      )
    }
    await tx.run('UPDATE checkpoints SET finished_at = $1 WHERE id = $2', [nowIso(), checkpointId])
  })
}

/** Checkpoints of one conversation, oldest first, in API shape (no pre-images). */
export async function listConversationCheckpoints(
  db: Db,
  orgId: string,
  conversationId: string,
): Promise<ConversationCheckpoint[]> {
  const rows = await db.all<CheckpointRow>(
    `SELECT id, org_id, conversation_id, device_id, user_message_id, cwd, created_at, finished_at, rewound_at
       FROM checkpoints
      WHERE conversation_id = $1 AND org_id = $2
      ORDER BY created_at ASC, ctid ASC`,
    [conversationId, orgId],
  )
  if (rows.length === 0) return []
  const fileRows = await db.all<CheckpointFileRow>(
    `SELECT checkpoint_id, path, kind, existed_before, preimage_base64, captured, capture, reason
       FROM checkpoint_files
      WHERE checkpoint_id IN (${rows.map((_, i) => `$${i + 1}`).join(', ')})
      ORDER BY position ASC`,
    rows.map((row) => row.id),
  )
  const filesByCheckpoint = new Map<string, CheckpointFileRow[]>()
  for (const file of fileRows) {
    const list = filesByCheckpoint.get(file.checkpoint_id) ?? []
    list.push(file)
    filesByCheckpoint.set(file.checkpoint_id, list)
  }
  return rows.map((row) => {
    const { files, results } = splitRows(filesByCheckpoint.get(row.id) ?? [])
    const checkpoint: ConversationCheckpoint = {
      id: row.id,
      conversationId: row.conversation_id,
      deviceId: row.device_id,
      createdAt: row.created_at,
      summary: {
        modified: files.filter((f) => f.kind === 'modified').length,
        created: files.filter((f) => f.kind === 'created').length,
        deleted: files.filter((f) => f.kind === 'deleted').length,
        uncheckpointed: files.filter((f) => f.captured !== 1).length,
      },
      files: files.map((f) => fileEntry(f, results.get(f.path))),
    }
    if (row.cwd) checkpoint.cwd = row.cwd
    if (row.user_message_id) checkpoint.userMessageId = row.user_message_id
    if (row.finished_at) checkpoint.finishedAt = row.finished_at
    if (row.rewound_at) checkpoint.rewoundAt = row.rewound_at
    return checkpoint
  })
}

/* ---------------------------------------------------------------- rewind */

/**
 * Rewind a conversation to a checkpoint: undo that checkpoint's run and
 * every later run's file changes, and flag the undone messages.
 *
 * Per affected file, the EARLIEST checkpoint entry decides: a captured
 * pre-image is written back, a proven absence deletes the file, and an
 * uncheckpointed earliest entry makes the file not-restored (a later
 * run's pre-image describes a mid-undo state, not the target state, so
 * it is never substituted). File failures are collected per file — the
 * rewind continues and reports every miss; it never claims a silent
 * partial success.
 *
 * Each checkpoint's files are restored through an access rooted at
 * THAT checkpoint's stored capture-time cwd: a rewound range can span
 * a working-directory change, and a single root would leave the other
 * runs' files outside the jail — unrestored, while their messages
 * still flag rewound. Accesses are built here, one per distinct
 * stored cwd in the range (a null stored cwd reproduces the hub-cwd jail,
 * matching capture). For an open-terminal device the cwd never roots
 * the access — its files API takes the stored absolute paths as-is —
 * so the grouping is a no-op there. Messages after the target run's prompt are flagged
 * `rewound` (and messages at or before it are un-flagged, so the flag
 * always describes the current rewind point); nothing is deleted.
 *
 * Throws NotFoundError when the checkpoint is not this conversation's
 * in this org (the tenancy boundary — a foreign checkpoint is a 404),
 * and ConflictError when the target checkpoint is unfinished: entries
 * are persisted only when a run finishes, so an unfinished row (its
 * run still going elsewhere, or the hub died mid-run) has nothing to
 * restore, and rewinding it would flag messages and stamp rewound_at
 * while changing no files.
 */
export async function performRewind(
  db: Db,
  input: {
    orgId: string
    conversation: Pick<ConversationRow, 'id' | 'device_id' | 'user_id'>
    checkpointId: string
  },
): Promise<RewindResult> {
  // Hold for whole device span: archival can't move rows out from
  // under restores, however long device takes.
  return withConversationWorkHold(db, input.orgId, input.conversation.id, () => performRewindInner(db, input))
}
async function performRewindInner(
  db: Db,
  input: {
    orgId: string
    conversation: Pick<ConversationRow, 'id' | 'device_id' | 'user_id'>
    checkpointId: string
  },
): Promise<RewindResult> {
  const { orgId, conversation, checkpointId } = input
  const checkpoints = await db.all<CheckpointRow>(
    `SELECT id, org_id, conversation_id, device_id, user_message_id, cwd, created_at, finished_at, rewound_at
       FROM checkpoints
      WHERE conversation_id = $1 AND org_id = $2
      ORDER BY created_at ASC, ctid ASC`,
    [conversation.id, orgId],
  )
  const targetIndex = checkpoints.findIndex((row) => row.id === checkpointId)
  if (targetIndex === -1) throw new NotFoundError('checkpoint not found')
  const target = checkpoints[targetIndex] as CheckpointRow
  if (target.device_id !== conversation.device_id) {
    throw new NotFoundError('checkpoint not found')
  }
  if (!target.finished_at) {
    throw new ConflictError(
      'this checkpoint is not finished; its run has not completed, so there is nothing to rewind to yet',
    )
  }
  const affected = checkpoints.slice(targetIndex)

  // One access per distinct stored cwd in the rewound range: the
  // target checkpoint's root is right for its own files, but a later
  // checkpoint captured under a different working directory needs its
  // own root, or its files fall outside the one jail and land in
  // notRestored while their run's messages still flag rewound. All
  // accesses are built before any file is touched, so a build failure
  // (an unknown device) aborts the rewind untouched — as it did when
  // the caller built the single access.
  const accessByCwd = new Map<string | null, CheckpointFileAccess | null>()
  for (const row of affected) {
    if (!accessByCwd.has(row.cwd)) {
      accessByCwd.set(
        row.cwd,
        await buildCheckpointAccess(db, orgId, conversation.device_id, conversation.user_id, row.cwd),
      )
    }
  }
  const cwdByCheckpointId = new Map(affected.map((row) => [row.id, row.cwd]))

  const fileRows =
    affected.length > 0
      ? await db.all<CheckpointFileRow>(
          `SELECT checkpoint_id, path, kind, existed_before, preimage_base64, captured, capture, reason
             FROM checkpoint_files
            WHERE checkpoint_id IN (${affected.map((_, i) => `$${i + 1}`).join(', ')})
            ORDER BY position ASC`,
          affected.map((row) => row.id),
        )
      : []
  const filesByCheckpoint = new Map<string, CheckpointFileRow[]>()
  for (const file of fileRows) {
    const list = filesByCheckpoint.get(file.checkpoint_id) ?? []
    list.push(file)
    filesByCheckpoint.set(file.checkpoint_id, list)
  }

  // Earliest entry per path, in checkpoint order (target first).
  const earliest = new Map<string, CheckpointFileRow>()
  for (const checkpoint of affected) {
    for (const file of splitRows(filesByCheckpoint.get(checkpoint.id) ?? []).files) {
      if (!earliest.has(file.path)) earliest.set(file.path, file)
    }
  }

  const restored: string[] = []
  const deleted: string[] = []
  const notRestored: { path: string; reason: string }[] = []

  for (const [path, entry] of earliest) {
    const existedBefore = entry.existed_before === null ? null : entry.existed_before === 1
    if (entry.captured !== 1 || existedBefore === null) {
      notRestored.push({ path, reason: entry.reason ?? 'no pre-image was captured for this file' })
      continue
    }
    const access = accessByCwd.get(cwdByCheckpointId.get(entry.checkpoint_id) ?? null) ?? null
    if (!access) {
      notRestored.push({ path, reason: NO_FILES_API_REASON })
      continue
    }
    try {
      if (existedBefore) {
        const content =
          entry.preimage_base64 === null
            ? ''
            : Buffer.from(entry.preimage_base64, 'base64').toString('utf8')
        await access.write(path, content)
        restored.push(path)
      } else {
        await access.remove(path)
        deleted.push(path)
      }
    } catch {
      notRestored.push({
        path,
        reason: 'the restore operation failed on the device (it may be unreachable or the path may have changed)',
      })
    }
  }

  // Flag the undone messages. The anchor is the target run's user
  // message: everything after it belongs to an undone run. When the
  // anchor is unknown (legacy rows), fall back to the checkpoint's
  // creation time.
  const messages = await listMessageRows(db, conversation.id)
  const anchorIndex = target.user_message_id
    ? messages.findIndex((message) => message.id === target.user_message_id)
    : -1
  let messagesRewound = 0
  const rewoundIds: string[] = []
  for (const [index, message] of messages.entries()) {
    const rewound =
      anchorIndex >= 0 ? index > anchorIndex : message.created_at > target.created_at
    if (rewound) {
      messagesRewound += 1
      rewoundIds.push(message.id)
    }
  }
  // One UPDATE for every message in the conversation, not one per
  // changed row: the message list orders by (created_at, ctid), and
  // updating a subset would move just those rows' tuple versions past
  // the untouched ones, scrambling same-timestamp messages. Touching
  // every row in a single statement keeps their relative order.
  const now = nowIso()
  // Cross-process belt: hold is in-process, so commit under row lock,
  // refuse cold marker, verify every expected row actually updated.
  // Files may already be restored; 409 says retry (idempotent) rather
  // than claiming transcript rewound when it wasn't.
  await withTransaction(db, async (tx) => {
    const locked = await tx.get<{cold_archived_at:string|null}>(
      'SELECT cold_archived_at FROM conversations WHERE id=$1 AND org_id=$2 FOR UPDATE',[conversation.id,orgId])
    if (!locked || locked.cold_archived_at) throw new ConflictError('this conversation was just compressed by retention; files were restored but the transcript record did not land — try the rewind again')
    let msgCount = 0
    if (messages.length > 0) {
      msgCount = rewoundIds.length > 0
        ? await tx.run(`UPDATE messages SET rewound = CASE WHEN id IN (${rewoundIds.map((_, i) => `$${i + 2}`).join(', ')}) THEN 1 ELSE 0 END WHERE conversation_id = $1`, [conversation.id, ...rewoundIds])
        : await tx.run('UPDATE messages SET rewound = 0 WHERE conversation_id = $1', [conversation.id])
    }
    const cpCount = await tx.run(
      `UPDATE checkpoints SET rewound_at = CASE WHEN id = $1 THEN $2 ELSE NULL END WHERE conversation_id = $3 AND org_id = $4`,
      [target.id, now, conversation.id, orgId])
    if (msgCount !== messages.length || cpCount !== checkpoints.length) {
      throw new ConflictError('this conversation changed while the rewind ran; the transcript record did not land cleanly — try the rewind again')
    }
    await tx.run('UPDATE conversations SET updated_at = $1 WHERE id = $2 AND org_id = $3', [now, conversation.id, orgId])
  })
  await markUndone(db, conversation.id, affected.map((row) => row.id), [...restored, ...deleted])

  return { checkpointId: target.id, restored, deleted, notRestored, messagesRewound }
}

/* ------------------------------------------------------- one reply: undo */

async function markUndone(db: Db, conversationId: string, checkpointIds: string[], paths: string[]): Promise<void> {
  for (const checkpointId of checkpointIds) {
    for (const path of paths) {
      await db.run(
        `UPDATE checkpoint_files SET capture = 'undone'
          WHERE checkpoint_id = $1 AND path = $2 AND capture = 'after'
            AND checkpoint_id IN (SELECT id FROM checkpoints WHERE conversation_id = $3)`,
        [checkpointId, path, conversationId],
      )
    }
  }
}

interface ReplyInput {
  orgId: string
  conversation: Pick<ConversationRow, 'id' | 'device_id' | 'user_id'>
  checkpointId: string
}

/**
 * The files one run changed, each compared with the device as it is now.
 * Files the run did not change are left out, so an undo can never touch
 * them. Throws like {@link performRewind}.
 */
async function loadReplyChanges(db: Db, { orgId, conversation, checkpointId }: ReplyInput) {
  const row = await db.get<CheckpointRow>(
    `SELECT id, org_id, conversation_id, device_id, user_message_id, cwd, created_at, finished_at, rewound_at
       FROM checkpoints
      WHERE id = $1 AND conversation_id = $2 AND org_id = $3`,
    [checkpointId, conversation.id, orgId],
  )
  if (!row || row.device_id !== conversation.device_id) throw new NotFoundError('checkpoint not found')
  if (!row.finished_at) throw new ConflictError('this reply has not finished yet')
  const access = await buildCheckpointAccess(db, orgId, conversation.device_id, conversation.user_id, row.cwd)
  const { files, results } = splitRows(
    await db.all<CheckpointFileRow>(
      `SELECT checkpoint_id, path, kind, existed_before, preimage_base64, captured, capture, reason
         FROM checkpoint_files
        WHERE checkpoint_id = $1
        ORDER BY position ASC`,
      [row.id],
    ),
  )
  const shared = await pathsSharedWithOtherChats(db, conversation.user_id, row)
  const changes: ReplyChange[] = []
  for (const file of files) {
    const result = results.get(file.path)
    if (!result || runChanged(file, result) === false) continue
    const content = (row: CheckpointFileRow) =>
      row.captured !== 1 ? undefined : row.existed_before === 1 ? rowText(row) : null
    const before = content(file)
    const change: ReplyChange = { path: file.path, state: 'blocked', before, after: content(result) }
    changes.push(change)
    if (file.captured !== 1 || file.existed_before === null || !access) {
      change.reason = file.reason ?? NO_FILES_API_REASON
      continue
    }
    const now = await access.read(file.path)
    const is = (saved: CheckpointFileRow) =>
      saved.existed_before === 0
        ? now.status === 'missing'
        : now.status === 'ok' && now.content === rowText(saved)
    if (is(file)) change.state = 'same'
    else if (result.captured === 1 && is(result)) change.state = 'ready'
    else change.state = result.captured === 1 && now.status !== 'unreadable' ? 'changed' : 'unknown'
    if (result.captured !== 1) change.reason = result.reason ?? undefined
    if (now.status === 'unreadable') change.reason = now.reason
    // "As the reply left it" may include that other chat's work.
    if (change.state === 'ready' && shared.has(file.path)) {
      change.state = 'unknown'
      change.reason = 'Another chat was changing this file while this reply ran.'
    }
  }
  return { access, changes }
}

/** Paths the person's other chats on the device recorded while this run was going. */
async function pathsSharedWithOtherChats(db: Db, userId: string, row: CheckpointRow): Promise<Set<string>> {
  const rows = await db.all<{ path: string }>(
    `SELECT f.path
       FROM conversations v
       JOIN checkpoints c ON c.conversation_id = v.id AND c.org_id = v.org_id
       JOIN checkpoint_files f ON f.checkpoint_id = c.id
      WHERE v.org_id = $1 AND v.user_id = $2 AND v.id <> $3 AND c.device_id = $4
        AND c.created_at < $5 AND c.finished_at > $6 AND f.capture IN ('pre', 'posthoc')`,
    [row.org_id, userId, row.conversation_id, row.device_id, row.finished_at, row.created_at],
  )
  return new Set(rows.map((other) => other.path))
}

/**
 * Whether another of the person's chats is running in the same (or a
 * nested) folder of the device. Its files are not recorded until it ends, so an undo must wait.
 */
export async function otherChatRunningHere(
  db: Db,
  input: ReplyInput,
  isRunning: (conversationId: string) => boolean,
): Promise<boolean> {
  const { orgId, conversation, checkpointId } = input
  const rows = await db.all<{ conversation_id: string; cwd: string | null; mine: string | null }>(
    `SELECT c.conversation_id, c.cwd, t.cwd AS mine
       FROM conversations v
       JOIN checkpoints c ON c.conversation_id = v.id AND c.org_id = v.org_id
       JOIN checkpoints t ON t.org_id = c.org_id AND t.device_id = c.device_id
      WHERE v.org_id = $1 AND v.user_id = $2 AND v.id <> $3 AND c.finished_at IS NULL
        AND t.id = $4 AND t.conversation_id = $3`,
    [orgId, conversation.user_id, conversation.id, checkpointId],
  )
  const inside = (a: string, b: string) => a === b || a.startsWith(`${b.replace(/\/+$/, '')}/`)
  return rows.some(
    ({ conversation_id, cwd, mine }) =>
      isRunning(conversation_id) && (!cwd || !mine || inside(cwd, mine) || inside(mine, cwd)),
  )
}

export async function listReplyChanges(db: Db, input: ReplyInput): Promise<ReplyChange[]> {
  return withConversationWorkHold(db, input.orgId, input.conversation.id, async () =>
    (await loadReplyChanges(db, input)).changes,
  )
}

/**
 * Put back the files one run changed. Messages are not touched. A file
 * edited since (or that cannot be checked) is left alone unless its path
 * is in `overwrite`, so nothing newer is lost without the user being told.
 */
export async function undoReply(db: Db, input: ReplyInput & { overwrite: string[] }): Promise<UndoResult> {
  return withConversationWorkHold(db, input.orgId, input.conversation.id, async () => {
    const { access, changes } = await loadReplyChanges(db, input)
    const overwrite = new Set(input.overwrite)
    const result: UndoResult = { restored: [], deleted: [], notRestored: [] }
    const done: string[] = []
    for (const { path, state, before, reason } of changes) {
      if (state === 'same') {
        done.push(path)
      } else if (state === 'blocked' || !access || before === undefined) {
        result.notRestored.push({ path, reason: reason ?? NO_FILES_API_REASON })
      } else if (state !== 'ready' && !overwrite.has(path)) {
        result.notRestored.push({ path, reason: 'it changed after this reply, or could not be checked, so it was left as it is' })
      } else {
        try {
          // `before` is null exactly when the file did not exist before the run.
          if (before === null) {
            await access.remove(path)
            result.deleted.push(path)
          } else {
            await access.write(path, before)
            result.restored.push(path)
          }
          done.push(path)
        } catch {
          result.notRestored.push({ path, reason: 'the restore operation failed on the device' })
        }
      }
    }
    await markUndone(db, input.conversation.id, [input.checkpointId], done)
    return result
  })
}

/* -------------------------------------------------------------- helpers */

function stringField(args: unknown, ...keys: string[]): string | null {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return null
  const record = args as Record<string, unknown>
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return null
}

/** Most line edits {@link countLineChanges} searches before giving up. */
const MAX_COUNTED_EDITS = 4_000

/**
 * Lines a minimal diff adds and removes (Myers' edit distance, matching
 * `git diff --numstat`), or null when the files differ too much to count.
 */
export function countLineChanges(before: string, after: string): { added: number; removed: number } | null {
  const a = before ? before.split(/(?<=\n)/) : []
  const b = after ? after.split(/(?<=\n)/) : []
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1
  let end = 0
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1
  const n = a.length - start - end
  const m = b.length - start - end
  if (n === 0 || m === 0) return { added: m, removed: n }
  const max = Math.min(n + m, MAX_COUNTED_EDITS)
  const offset = max + 1
  const v = new Int32Array(2 * max + 3)
  for (let d = 0; d <= max; d += 1) {
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)
          ? v[offset + k + 1]!
          : v[offset + k - 1]! + 1
      let y = x - k
      while (x < n && y < m && a[start + x] === b[start + y]) {
        x += 1
        y += 1
      }
      v[offset + k] = x
      if (x >= n && y >= m) return { added: (d + m - n) / 2, removed: (d + n - m) / 2 }
    }
  }
  return null
}

/** The stored text of a row; '' for an absent file. */
function rowText(row: CheckpointFileRow): string {
  return row.preimage_base64 === null ? '' : Buffer.from(row.preimage_base64, 'base64').toString('utf8')
}

/** Split a checkpoint's rows into its files and the run results, by path. */
function splitRows(rows: CheckpointFileRow[]) {
  const files: CheckpointFileRow[] = []
  const results = new Map<string, CheckpointFileRow>()
  for (const row of rows) {
    if (row.capture === 'after' || row.capture === 'undone') results.set(row.path, row)
    else files.push(row)
  }
  return { files, results }
}

/** Whether the run left a file different; null when that cannot be told. */
function runChanged(before: CheckpointFileRow, after: CheckpointFileRow): boolean | null {
  if (before.capture === 'posthoc') return true
  if (before.existed_before === null || after.existed_before === null) return null
  if (before.existed_before !== after.existed_before) return true
  if (after.existed_before === 0) return false
  if (before.captured !== 1 || after.captured !== 1) return null
  return rowText(before) !== rowText(after)
}

function fileEntry(file: CheckpointFileRow, result: CheckpointFileRow | undefined): CheckpointFileEntry {
  const entry: CheckpointFileEntry = {
    path: file.path,
    kind: file.kind as CheckpointFileKind,
    captured: file.captured === 1,
    ...(file.captured !== 1 && file.reason ? { reason: file.reason } : {}),
  }
  if (!result) return entry
  entry.changed = runChanged(file, result)
  if (result.capture === 'undone') entry.undone = true
  if (file.captured === 1 && result.captured === 1) {
    Object.assign(entry, countLineChanges(rowText(file), rowText(result)) ?? {})
  }
  return entry
}

/** Join a git repo root with a status path (both device-side POSIX paths). */
function joinRemotePath(root: string, path: string): string {
  return root.endsWith('/') ? `${root}${path}` : `${root}/${path}`
}
