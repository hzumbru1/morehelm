import { createHash } from 'node:crypto'

/** Identifies a file's text, so a save can tell whether it is still the one that was opened. */
export const fileVersion = (content: string): string => createHash('sha256').update(content).digest('hex')
