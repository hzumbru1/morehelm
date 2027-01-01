import { Buffer } from 'node:buffer'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildPromptBlocks } from '../src/acp/acp.js'
import { BINARY_MIME_TYPE, saveAttachmentFiles } from '../src/attachment-files.js'
import type { OpenTerminalConfig } from '../src/device/open-terminal.js'
import type { PromptAttachment } from '../src/harness.js'
import { MAX_INLINE_UNKNOWN_TEXT_BYTES, storedAttachmentType } from '../src/routes/attachments.js'

const STL = Buffer.from([0, 1, 2, 250, 251, 0, 42])
const file = (over: Partial<PromptAttachment> = {}): PromptAttachment => ({
  id: 'att1',
  filename: 'bracket.stl',
  mimeType: BINARY_MIME_TYPE,
  dataBase64: STL.toString('base64'),
  ...over,
})

describe('storedAttachmentType', () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])

  it('takes any file, and keeps only types the hub can read', () => {
    expect(storedAttachmentType(STL, 'model/stl')).toBe(BINARY_MIME_TYPE)
    expect(storedAttachmentType(STL, '')).toBe(BINARY_MIME_TYPE)
    expect(storedAttachmentType(Buffer.from('print(1)'), 'text/x-python')).toBe('text/plain')
    expect(storedAttachmentType(PNG, 'image/png')).toBe('image/png')
  })

  it('never stores a type a browser would run', () => {
    const html = Buffer.from('<script>alert(1)</script>')
    for (const type of ['text/html', 'image/svg+xml', 'application/javascript']) {
      expect(storedAttachmentType(html, type)).toBe('text/plain')
    }
  })

  it('treats a mislabelled or oversized picture as a file', () => {
    expect(storedAttachmentType(PNG, 'image/jpeg')).toBe(BINARY_MIME_TYPE)
    expect(storedAttachmentType(Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024)]), 'image/png')).toBe(BINARY_MIME_TYPE)
  })

  it('does not put a large text-based model into the prompt', () => {
    const ascii = Buffer.from('facet normal 0 0 0\n'.repeat(10_000))
    expect(ascii.length).toBeGreaterThan(MAX_INLINE_UNKNOWN_TEXT_BYTES)
    expect(storedAttachmentType(ascii, 'model/stl')).toBe(BINARY_MIME_TYPE)
  })
})

describe('saving on the hub computer', () => {
  let cwd: string
  beforeEach(async () => { cwd = await mkdtemp(join(tmpdir(), 'mh-files-')) })
  afterEach(() => rm(cwd, { recursive: true, force: true }))

  it('saves the exact bytes in a folder git ignores, and tells the agent where', async () => {
    const [saved] = await saveAttachmentFiles([file()], { localCwd: cwd })
    expect(saved!.devicePath).toBe(join(cwd, '.morehelm-files', 'att1', 'bracket.stl'))
    expect(await readFile(saved!.devicePath!)).toEqual(STL)
    expect(await readFile(join(cwd, '.morehelm-files', '.gitignore'), 'utf8')).toBe('*\n')
    const prompt = JSON.stringify(buildPromptBlocks('look', [saved!], { image: true, audio: false, embeddedContext: true }))
    expect(prompt).toContain('.morehelm-files')
    expect(prompt).not.toContain('was not sent')
  })

  it('leaves files the agent gets in the prompt alone', async () => {
    const text = file({ mimeType: 'text/plain' })
    expect(await saveAttachmentFiles([text], { localCwd: cwd })).toEqual([text])
  })

  it('keeps an awkward name inside its folder', async () => {
    const [saved] = await saveAttachmentFiles([file({ filename: '..\\..\\a:b?.stl' })], { localCwd: cwd })
    expect(saved!.devicePath).toBe(join(cwd, '.morehelm-files', 'att1', '.._.._a_b_.stl'))
    const [dots] = await saveAttachmentFiles([file({ filename: '..' })], { localCwd: cwd })
    expect(dots!.devicePath).toBe(join(cwd, '.morehelm-files', 'att1', 'file'))
  })

  it('does not follow a link planted in the folder', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'mh-outside-'))
    await symlink(outside, join(cwd, '.morehelm-files'))
    await expect(saveAttachmentFiles([file()], { localCwd: cwd })).rejects.toThrow('link')
    await rm(outside, { recursive: true })
  })

  it('fails a prompt whose file is lost, but not for project files or a readable ZIP', async () => {
    await writeFile(join(cwd, '.morehelm-files'), 'in the way')
    await expect(saveAttachmentFiles([file()], { localCwd: cwd })).rejects.toThrow('could not copy "bracket.stl"')
    expect((await saveAttachmentFiles([file()], { localCwd: cwd }, { optional: true }))[0]!.devicePath).toBeUndefined()
    const zip = file({ mimeType: 'application/zip', extractedText: 'contents' })
    expect((await saveAttachmentFiles([zip], { localCwd: cwd }))[0]!.devicePath).toBeUndefined()
  })
})

describe('saving on a device', () => {
  let server: Server
  let config: OpenTerminalConfig
  const calls: string[] = []
  const stored = new Map<string, number>()

  beforeEach(async () => {
    calls.length = 0
    stored.clear()
    server = createServer((req, res) => {
      const url = new URL(req.url!, 'http://device')
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = Buffer.concat(chunks)
        const directory = url.searchParams.get('directory') ?? ''
        res.setHeader('content-type', 'application/json')
        if (url.pathname === '/files/list') {
          const dir = directory === '.' ? '/home/dev' : directory
          const size = stored.get(dir)
          if (dir.includes('.morehelm-files') && size === undefined) return void res.writeHead(404).end('{}')
          return void res.end(JSON.stringify({ dir, entries: size === undefined ? [] : [{ name: 'bracket.stl', type: 'file', size }] }))
        }
        calls.push(`${url.pathname} ${directory || (JSON.parse(body.toString()) as { path: string }).path}`)
        if (url.pathname === '/files/upload') {
          expect(body.includes(STL)).toBe(true)
          stored.set(directory, STL.length)
        }
        res.end('{}')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    config = { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: 't' } as OpenTerminalConfig
  })
  afterEach(() => new Promise((resolve) => server.close(resolve)))

  it('uploads once into the chat folder, or the home folder when the chat has none', async () => {
    const [saved] = await saveAttachmentFiles([file()], { config, cwd: '/work/repo' })
    expect(saved!.devicePath).toBe('/work/repo/.morehelm-files/att1/bracket.stl')
    expect(calls).toEqual(['/files/write /work/repo/.morehelm-files/.gitignore', '/files/upload /work/repo/.morehelm-files/att1'])
    await saveAttachmentFiles([file()], { config, cwd: '/work/repo' })
    expect(calls).toHaveLength(2)
    const [home] = await saveAttachmentFiles([file()], { config, cwd: null })
    expect(home!.devicePath).toBe('/home/dev/.morehelm-files/att1/bracket.stl')
  })
})
