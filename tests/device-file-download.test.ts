import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { deviceFileDownloadUrl, fetchDeviceFile, fileNameFromPath } from '../apps/web/src/device-file-download.ts'

describe('downloading a file from a device', () => {
  it('builds an encoded URL and a plain file name', () => {
    assert.equal(deviceFileDownloadUrl('d 1', '/a/b&c.zip'), '/api/devices/d%201/files/download?path=%2Fa%2Fb%26c.zip')
    assert.equal(fileNameFromPath('C:\\work\\part.3mf'), 'part.3mf')
  })

  it('returns the bytes of a good answer', async () => {
    const blob = await fetchDeviceFile('/x', async () => new Response('bytes'))
    assert.equal(await blob.text(), 'bytes')
  })

  // A plain download link saves an error answer to disk under the file's name.
  it('reports an error answer instead of saving it as the file', async () => {
    const refused = async () => new Response(JSON.stringify({ error: 'device is disconnected' }), { status: 409 })
    await assert.rejects(fetchDeviceFile('/x', refused), /device is disconnected/)
    await assert.rejects(fetchDeviceFile('/x', async () => new Response('<html>', { status: 502 })), /502/)
  })
})
