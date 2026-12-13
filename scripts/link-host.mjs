/**
 * Development helper: expose the installed DSH host packages to this checkout.
 *
 * The plugin imports `@deepseek-ai/dsh-session-store` and `@deepseek-ai/schemastery`
 * at runtime. Inside a DSH profile the launcher's runtime resolver supplies
 * them; a bare `node scripts/contract.mjs` from this directory does not, so
 * this script links the host copies into `./node_modules/@deepseek-ai/`.
 *
 * Junctions are used on Windows and symlinks elsewhere. Existing links are left
 * untouched. Nothing here is packed: `package.json.files` never includes
 * `node_modules`.
 *
 * Usage:
 *   node scripts/link-host.mjs [--dsh-root <path>]
 */

import { existsSync, mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'

const DEFAULT_DSH_ROOT = 'C:/Users/Lenovo/AppData/Local/Programs/DeepSeek Harness/resources/app/dsh'
const rootIndex = process.argv.indexOf('--dsh-root')
const dshRoot = rootIndex >= 0 ? process.argv[rootIndex + 1] : (process.env.DSH_INSTALL_ROOT ?? DEFAULT_DSH_ROOT)

const source = join(dshRoot, 'node_modules', '@deepseek-ai')
if (!existsSync(source)) {
  console.error(`dsh installation not found: ${source}`)
  process.exitCode = 1
} else {
  const target = join(process.cwd(), 'node_modules', '@deepseek-ai')
  mkdirSync(target, { recursive: true })
  const packages = ['schemastery', 'dsh-llm', 'dsh-session', 'dsh-session-store', 'cordis', 'dsh-attachment', 'dsh-brand', 'dsh-util-values']
  for (const name of packages) {
    const from = join(source, name)
    const to = join(target, name)
    if (!existsSync(from)) {
      console.log(`skip ${name} (not installed in the host)`)
      continue
    }
    if (existsSync(to)) {
      console.log(`keep ${name} (already linked)`)
      continue
    }
    try {
      symlinkSync(from, to, process.platform === 'win32' ? 'junction' : 'dir')
      console.log(`link ${name} -> ${from}`)
    } catch (error) {
      console.log(`fail ${name}: ${String(error)}`)
    }
  }
}
