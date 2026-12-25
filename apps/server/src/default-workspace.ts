/**
 * The default working directory for conversations that do not name one
 * (docs/remote-execution.md, "Per-conversation working directory").
 *
 * The convention across local agent apps that are not project-centric
 * editors is a dedicated, app-managed workspace folder rather than the
 * user's home or the app's own install/working directory: OpenClaw
 * defaults its agent to `~/.openclaw/workspace` (created on setup,
 * overridable via `OPENCLAW_WORKSPACE_DIR`), and Claude Cowork runs in
 * a folder the user can see. MoreHelm follows the same shape:
 *
 *   - local device: `<hub home>/.morehelm/workspace` on the hub
 *     (`MOREHELM_WORKSPACE_DIR` overrides), created on demand;
 *   - open-terminal device: `<device home>/.morehelm/workspace`,
 *     created on demand through the device's file API.
 *
 * The resolved directory is STORED as the conversation's cwd at
 * creation time, so the run spawn, the checkpoint jail and the
 * checkpoint rows all root there exactly as they do for an explicit
 * cwd, and the conversation UI shows the folder like any other. Only
 * conversations created while this default applies carry it: older
 * conversations with a NULL cwd keep the legacy meaning (device home /
 * hub working directory) so their checkpoint history is never
 * re-rooted underneath them.
 */
import { realpathSync } from 'node:fs'
import { mkdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import type { OpenTerminalConfig } from './device/open-terminal.js'
import { isOpenTerminalDirectory, listOpenTerminalFiles, writeOpenTerminalFile } from './device/open-terminal.js'
import { configuredWorkspaceRoot } from './device/local.js'
import { LEGACY_DEVICE_WORKSPACE } from './legacy-names.js'
import { BadRequestError, ForbiddenError } from './tenancy.js'

/** Environment variable overriding the local default workspace folder. */
export const WORKSPACE_DIR_ENV = 'MOREHELM_WORKSPACE_DIR'

/** Marker file seeded into a device workspace folder when it is created. */
export const DEVICE_WORKSPACE_MARKER = '.morehelm-workspace'

const DEVICE_WORKSPACE_MARKER_CONTENT =
  'This folder is the default workspace MoreHelm created for agent runs on this\n' +
  'device. Conversations without their own working directory run here.\n'

function isWithinWorkspaceRoot(candidate: string, realWorkspaceRoot: string): boolean {
  return candidate === realWorkspaceRoot || candidate.startsWith(realWorkspaceRoot + sep)
}

/**
 * Resolve symlinks on the deepest existing ancestor of `targetPath` and reattach
 * any not-yet-created trailing segments. This lets containment checks against
 * `MOREHELM_WORKSPACE_ROOT` succeed on platforms with symlinked temp roots
 * (such as macOS `/var` -> `/private/var`) while still catching symlink escapes
 * in any existing path prefix.
 */
function resolveCanonicalWithMissingTailSync(targetPath: string): string {
  const abs = resolve(targetPath)
  const tail: string[] = []
  let current = abs
  while (true) {
    try {
      const real = realpathSync(current)
      return tail.length > 0 ? join(real, ...tail.reverse()) : real
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
      const parent = dirname(current)
      if (parent === current) return abs
      tail.push(basename(current))
      current = parent
    }
  }
}

/**
 * Resolve `MOREHELM_WORKSPACE_ROOT` to its canonical realpath when configured,
 * or return `null` when unset. Throws `400` if configured to a missing path.
 */
export async function resolveConfiguredWorkspaceRoot(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const workspaceRoot = configuredWorkspaceRoot(env)
  if (!workspaceRoot) return null
  try {
    return await realpath(workspaceRoot)
  } catch {
    throw new BadRequestError('MOREHELM_WORKSPACE_ROOT does not exist on this host')
  }
}

/**
 * Verify a local working directory exists, is a directory, resolves cleanly
 * via `realpath`, and (when `MOREHELM_WORKSPACE_ROOT` is configured) stays
 * strictly contained within the canonical workspace root. Returns the
 * canonical realpath so callers pass it directly to the harness.
 */
export async function resolveAndAssertLocalWorkspaceCwd(
  rawCwd: string,
  options: { env?: NodeJS.ProcessEnv; missingMessage?: string } = {},
): Promise<string> {
  const env = options.env ?? process.env
  const realWorkspaceRoot = await resolveConfiguredWorkspaceRoot(env)
  let stats
  try {
    stats = await stat(rawCwd)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new BadRequestError(
        options.missingMessage ?? `working directory does not exist on the hub: ${rawCwd}`,
      )
    }
    throw new BadRequestError(
      `could not verify the working directory on the hub: ${err instanceof Error ? err.message : 'filesystem error'}`,
    )
  }
  if (!stats.isDirectory()) {
    throw new BadRequestError(`working directory is not a directory: ${rawCwd}`)
  }
  let resolved: string
  try {
    resolved = await realpath(rawCwd)
  } catch (err) {
    throw new BadRequestError(
      `could not verify the working directory on the hub: ${err instanceof Error ? err.message : 'filesystem error'}`,
    )
  }
  if (realWorkspaceRoot && !isWithinWorkspaceRoot(resolved, realWorkspaceRoot)) {
    throw new ForbiddenError('working directory is outside MOREHELM_WORKSPACE_ROOT')
  }
  return resolved
}

/**
 * The local default workspace directory, before creation:
 *   - when `MOREHELM_WORKSPACE_ROOT` is configured, defaults to its canonical
 *     root unless `MOREHELM_WORKSPACE_DIR` is explicitly set *within* that
 *     root (throwing `ForbiddenError` if `MOREHELM_WORKSPACE_DIR` escapes it);
 *   - when `MOREHELM_WORKSPACE_ROOT` is unset, uses `MOREHELM_WORKSPACE_DIR`
 *     when set, else `~/.morehelm/workspace` under the hub user's home.
 */
export function defaultLocalWorkspaceDir(env: NodeJS.ProcessEnv = process.env): string {
  const workspaceRoot = configuredWorkspaceRoot(env)
  const override = env[WORKSPACE_DIR_ENV]?.trim()
  if (workspaceRoot) {
    let realWorkspaceRoot: string
    try {
      realWorkspaceRoot = realpathSync(workspaceRoot)
    } catch {
      throw new BadRequestError('MOREHELM_WORKSPACE_ROOT does not exist on this host')
    }
    if (!override) return realWorkspaceRoot
    let canonicalOverride: string
    try {
      canonicalOverride = resolveCanonicalWithMissingTailSync(override)
    } catch (err) {
      throw new BadRequestError(
        `could not verify MOREHELM_WORKSPACE_DIR: ${err instanceof Error ? err.message : 'filesystem error'}`,
      )
    }
    if (!isWithinWorkspaceRoot(canonicalOverride, realWorkspaceRoot)) {
      throw new ForbiddenError('MOREHELM_WORKSPACE_DIR is outside MOREHELM_WORKSPACE_ROOT')
    }
    return canonicalOverride
  }
  if (override) return override
  return join(homedir(), '.morehelm', 'workspace')
}

/**
 * Create the local default workspace directory if needed and return its
 * canonical (realpath) form, matching how explicit local cwds are
 * stored. Throws when the directory cannot be created or escapes
 * `MOREHELM_WORKSPACE_ROOT`.
 */
export async function ensureLocalWorkspaceDir(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const dir = defaultLocalWorkspaceDir(env)
  await mkdir(dir, { recursive: true })
  return resolveAndAssertLocalWorkspaceCwd(dir, { env })
}

/**
 * The default workspace directory on an open-terminal device, given
 * the device user's home directory as the file API reports it. Joined
 * with `/` like every other device path the hub constructs (see
 * resolveOpencodeConfigPath in routes/conversations.ts).
 */
export function deviceWorkspaceDir(homePath: string): string {
  return `${homePath.replace(/\/+$/, '')}/.morehelm/workspace`
}

/**
 * Resolve (creating when needed) the default workspace directory on an
 * open-terminal device. Returns the directory path, or null when it
 * could not be established — the caller then falls back to the legacy
 * NULL cwd (device home) rather than failing the conversation: a
 * device whose file API cannot create the folder still gets its
 * conversation, just rooted where it always was.
 *
 * Creation is a probe-and-seed: the folder is checked, a marker file
 * is written into it (the file API creates parent directories for the
 * hub's config writes, which is how delivered config lands), and the
 * folder is checked again. Only a folder that verifiably exists is
 * returned.
 */
export async function ensureDeviceWorkspaceDir(config: OpenTerminalConfig): Promise<string | null> {
  try {
    const home = await listOpenTerminalFiles(config, '.')
    const dir = deviceWorkspaceDir(home.path)
    if (await isOpenTerminalDirectory(config, dir)) return dir
    // Earlier chats left their files here, so stay with it.
    const legacy = `${home.path.replace(/\/+$/, '')}/${LEGACY_DEVICE_WORKSPACE}`
    if (await isOpenTerminalDirectory(config, legacy)) return legacy
    await writeOpenTerminalFile(config, `${dir}/${DEVICE_WORKSPACE_MARKER}`, DEVICE_WORKSPACE_MARKER_CONTENT)
    if (await isOpenTerminalDirectory(config, dir)) return dir
    return null
  } catch {
    return null
  }
}
