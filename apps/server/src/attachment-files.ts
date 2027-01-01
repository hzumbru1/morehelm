/**
 * Attachments the agent has to open as files (an .stl, a ZIP, an unusual photo format)
 * are saved on the computer it runs on, next to the chat's own files: agents may read
 * their working folder without asking. The folder ignores itself, so git never sees it.
 */
import { Buffer } from 'node:buffer'
import { lstat, mkdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ZIP_MIME_TYPE } from './archive-extract.js'
import {
  listOpenTerminalFiles,
  uploadOpenTerminalFile,
  writeOpenTerminalFile,
  type OpenTerminalConfig,
} from './device/open-terminal.js'
import type { PromptAttachment } from './harness.js'
import { ConflictError } from './tenancy.js'

/** Stored type of a file the hub cannot read; see `storedAttachmentType`. */
export const BINARY_MIME_TYPE = 'application/octet-stream'

export const ATTACHMENT_FOLDER = '.morehelm-files'

/** Where the run happens: a device folder (its home when null), or a folder on the hub itself. */
export type AttachmentTarget = { config: OpenTerminalConfig; cwd: string | null } | { localCwd: string }

/** A name every system accepts, still recognisable as the uploaded one. */
function safeFileName(filename: string): string {
  const name = filename.replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_').replace(/[. ]+$/, '')
  return name || 'file'
}

async function saveOnDevice(config: OpenTerminalConfig, cwd: string | null, id: string, name: string, bytes: Buffer): Promise<string> {
  const base = (await listOpenTerminalFiles(config, cwd ?? '.')).path.replace(/[\\/]+$/, '')
  const root = `${base}/${ATTACHMENT_FOLDER}`
  const path = `${root}/${id}/${name}`
  // Project files come with every prompt; don't send them again.
  const saved = await listOpenTerminalFiles(config, `${root}/${id}`).catch(() => null)
  if (saved?.entries.some((entry) => entry.name === name && entry.size === bytes.length)) return path
  await writeOpenTerminalFile(config, `${root}/.gitignore`, '*\n')
  await uploadOpenTerminalFile(config, path, bytes)
  return path
}

async function saveLocally(cwd: string, id: string, name: string, bytes: Buffer): Promise<string> {
  const root = join(cwd, ATTACHMENT_FOLDER)
  const path = join(root, id, name)
  await mkdir(root, { recursive: true })
  if ((await lstat(root)).isSymbolicLink()) throw new Error(`${ATTACHMENT_FOLDER} is a link to another folder`)
  if ((await stat(path).catch(() => null))?.size === bytes.length) return path
  await mkdir(join(root, id), { recursive: true })
  await writeFile(join(root, '.gitignore'), '*\n')
  await writeFile(path, bytes)
  return path
}

/**
 * Save the attachments that need it and return them with their path. A file that cannot be
 * saved fails the prompt when nothing else of it would reach the agent, unless it is only
 * project context (`optional`).
 */
export async function saveAttachmentFiles(
  attachments: readonly PromptAttachment[],
  target: AttachmentTarget,
  options: { optional?: boolean } = {},
): Promise<PromptAttachment[]> {
  const result: PromptAttachment[] = []
  for (const attachment of attachments) {
    const binary = attachment.mimeType === BINARY_MIME_TYPE
    if (!attachment.id || (!binary && attachment.mimeType !== ZIP_MIME_TYPE)) {
      result.push(attachment)
      continue
    }
    const bytes = Buffer.from(attachment.dataBase64, 'base64')
    const name = safeFileName(attachment.filename)
    try {
      const devicePath =
        'localCwd' in target
          ? await saveLocally(target.localCwd, attachment.id, name, bytes)
          : await saveOnDevice(target.config, target.cwd, attachment.id, name, bytes)
      result.push({ ...attachment, devicePath })
    } catch (err) {
      if (binary && !options.optional) {
        const reason = err instanceof Error ? err.message : String(err)
        throw new ConflictError(`could not copy "${attachment.filename}" to the computer this chat runs on: ${reason}`)
      }
      result.push(attachment)
    }
  }
  return result
}

/** What the agent is told about a saved file. */
export function savedFileNote(attachment: PromptAttachment): string {
  const size = Buffer.byteLength(attachment.dataBase64, 'base64').toLocaleString('en-US')
  return `[Attached file "${attachment.filename}" (${size} bytes) is saved on this computer, open it from there: ${attachment.devicePath}]`
}
