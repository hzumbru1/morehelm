const EXT_MIME: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  json: 'application/json',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip',
}

/**
 * The type to upload a file as; any file is allowed, and the hub checks this against the
 * content. The extension wins over what the browser reports, which depends on the computer:
 * Windows calls a ZIP `application/x-zip-compressed`, and a CSV `application/vnd.ms-excel`
 * once Excel is installed.
 */
export function attachmentMimeType(file: { name: string; type: string }): string {
  const ext = file.name.toLowerCase().split('.').pop() ?? ''
  return EXT_MIME[ext] ?? (file.type.split(';', 1)[0] ?? '').trim().toLowerCase()
}
