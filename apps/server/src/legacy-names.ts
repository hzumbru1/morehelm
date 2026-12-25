/**
 * MoreHelm was called Overseeker until 0.8.0. The old name stays readable where
 * it was stored: in environment files, backups, 3D models, consents and folders
 * on devices. Nothing new is written with it.
 */
export const LEGACY_BACKUP_FORMAT = 'overseeker-backup'

/** Default workspace folder on a device, below its home directory. */
export const LEGACY_DEVICE_WORKSPACE = '.overseeker/workspace'

/**
 * Part of the hash that ties a consent to an MCP server's target. Changing it
 * would silently withdraw every consent already given.
 */
export const MCP_TARGET_HASH_DOMAIN = 'overseeker-mcp-target-v2'

/**
 * Give OVERSEEKER_* variables their MOREHELM_* name unless that is set too, so
 * that a setting such as a setup token is not dropped without anyone noticing.
 * Returns the old names it used.
 */
export function adoptLegacyEnv(env: NodeJS.ProcessEnv): string[] {
  const adopted: string[] = []
  for (const [name, value] of Object.entries(env)) {
    if (!name.startsWith('OVERSEEKER_') || value === undefined) continue
    const current = name.replace('OVERSEEKER_', 'MOREHELM_')
    if (env[current] !== undefined) continue
    env[current] = value
    adopted.push(name)
  }
  return adopted
}
