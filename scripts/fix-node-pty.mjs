import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const prebuilds = path.join(root, 'node_modules/node-pty/prebuilds')
let fixed = 0
try {
  for (const dir of fs.readdirSync(prebuilds)) {
    const helper = path.join(prebuilds, dir, 'spawn-helper')
    if (fs.existsSync(helper)) {
      fs.chmodSync(helper, 0o755)
      fixed++
    }
  }
} catch {
  // node-pty not installed yet; nothing to do
}
if (fixed) console.log(`[fix-node-pty] marked ${fixed} spawn-helper binary(ies) executable`)
