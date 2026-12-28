import { describe, expect, it } from 'vitest'
import { glbInMillimetres } from '../src/routes/artifacts.js'

function glb(json: object, bin = Buffer.from([1, 2, 3, 4])): Buffer {
  let text = Buffer.from(JSON.stringify(json))
  text = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, ' ')])
  const chunk = (data: Buffer, type: number) => {
    const head = Buffer.alloc(8)
    head.writeUInt32LE(data.length, 0)
    head.writeUInt32LE(type, 4)
    return Buffer.concat([head, data])
  }
  const body = Buffer.concat([chunk(text, 0x4e4f534a), chunk(bin, 0x004e4942)])
  const header = Buffer.alloc(12)
  header.write('glTF', 0)
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(12 + body.length, 8)
  return Buffer.concat([header, body])
}

const read = (file: Buffer) => JSON.parse(file.subarray(20, 20 + file.readUInt32LE(12)).toString())

describe('imported GLB files', () => {
  const scene = { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0, 1] }], nodes: [{ name: 'a' }, { name: 'b' }] }

  it('turns the metres of the glTF format into millimetres, keeping the geometry', () => {
    const out = glbInMillimetres(glb(scene))
    expect(read(out).scenes[0].nodes).toEqual([2])
    expect(read(out).nodes[2]).toEqual({ scale: [1000, 1000, 1000], children: [0, 1] })
    expect(out.readUInt32LE(8)).toBe(out.length)
    expect(out.length % 4).toBe(0)
    expect(out.subarray(out.length - 4)).toEqual(Buffer.from([1, 2, 3, 4]))
  })

  it('leaves a file MoreHelm itself wrote, which is already in millimetres', () => {
    const own = glb({ ...scene, asset: { version: '2.0', generator: 'https://github.com/mikedh/trimesh' } })
    expect(glbInMillimetres(own)).toBe(own)
  })

  it('leaves what it cannot read', () => {
    const junk = Buffer.from('glTF but not really a model')
    expect(glbInMillimetres(junk)).toBe(junk)
  })
})
