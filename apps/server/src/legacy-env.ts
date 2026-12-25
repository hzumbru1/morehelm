/** Imported first by index.ts, before any module reads its settings. */
import { adoptLegacyEnv } from './legacy-names.js'

const adopted = adoptLegacyEnv(process.env)
if (adopted.length > 0) {
  console.warn(`Rename OVERSEEKER_* settings to MOREHELM_*, still using: ${adopted.join(', ')}`)
}
