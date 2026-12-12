/**
 * Locate a runnable `codex` executable without relying on a shell.
 *
 * On Windows the npm install exposes `codex` as a `.cmd`/`.ps1` shim, and
 * Node's `spawn('codex')` cannot execute either (no PATHEXT resolution with
 * `shell: false`, and `shell: true` re-parses the command line). This module
 * resolves, in order:
 *
 *   1. an explicit `codexPath` from configuration,
 *   2. a `codex.exe` / native binary on `PATH`,
 *   3. the native binary hidden behind the npm `.cmd` shim
 *      (`node_modules/@openai/codex/.../vendor/<triple>/bin/codex.exe`),
 *   4. the `.cmd` shim itself, launched through `cmd.exe /d /s /c`.
 *
 * @module dsh-codex-app-provider/codex-command
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join } from 'node:path'

const IS_WINDOWS = process.platform === 'win32'
const EXE_SUFFIX = IS_WINDOWS ? '.exe' : ''

/** npm platform packages that carry the native Codex binary. */
const PLATFORM_PACKAGES = {
  'win32-x64': ['@openai/codex-win32-x64', 'x86_64-pc-windows-msvc'],
  'win32-arm64': ['@openai/codex-win32-arm64', 'aarch64-pc-windows-msvc'],
  'linux-x64': ['@openai/codex-linux-x64', 'x86_64-unknown-linux-musl'],
  'linux-arm64': ['@openai/codex-linux-arm64', 'aarch64-unknown-linux-musl'],
  'darwin-x64': ['@openai/codex-darwin-x64', 'x86_64-apple-darwin'],
  'darwin-arm64': ['@openai/codex-darwin-arm64', 'aarch64-apple-darwin'],
}

/** @returns {string[]} every directory named by the process `PATH`. */
export function pathDirectories() {
  const raw = process.env.PATH ?? process.env.Path ?? ''
  return raw.split(delimiter).map(entry => entry.trim()).filter(entry => entry.length > 0)
}

/**
 * Find one command name on `PATH`, preferring a native executable.
 * @param {string} name bare command name such as `codex`.
 * @returns {string | undefined} absolute candidate path.
 */
export function findOnPath(name) {
  const suffixes = IS_WINDOWS ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const directory of pathDirectories()) {
    for (const suffix of suffixes) {
      const candidate = join(directory, name + suffix)
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

/** The npm platform package + target triple for the running platform, when known. */
function platformPackage() {
  return PLATFORM_PACKAGES[`${process.platform}-${process.arch}`]
}

/**
 * Derive the native binary that one npm `.cmd`/`.js` shim ultimately executes.
 *
 * Both the plain layout (`<base>/node_modules/@openai/codex/vendor/...`) and
 * the optional-dependency layout
 * (`<base>/node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/...`)
 * are probed, because pnpm and npm produce different shapes.
 * @param {string} shimPath absolute path of the `codex.cmd` / `codex` / `codex.js` entry.
 * @returns {string | undefined} absolute path of the native executable.
 */
export function nativeBinaryBehindShim(shimPath) {
  const platform = platformPackage()
  if (platform === undefined) return undefined
  const [packageName, triple] = platform
  const base = dirname(shimPath)
  const packageRoot = join(base, 'node_modules', '@openai', 'codex')
  const candidates = [
    join(packageRoot, 'vendor', triple, 'bin', `codex${EXE_SUFFIX}`),
    join(packageRoot, 'node_modules', ...packageName.split('/'), 'vendor', triple, 'bin', `codex${EXE_SUFFIX}`),
    join(base, 'node_modules', ...packageName.split('/'), 'vendor', triple, 'bin', `codex${EXE_SUFFIX}`),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * Resolve one configured command into a spawn plan.
 *
 * The returned plan is consumed as `spawn(plan.command, [...plan.prefixArgs, ...args], { shell: plan.shell })`.
 * `shell: false` is used for every native executable, so paths containing
 * spaces need no quoting; only a `.cmd`/`.bat` shim falls back to `cmd.exe`.
 * @param {string} configured configured command, a bare name such as `codex` or an absolute path.
 * @returns {{ command: string, prefixArgs: string[], shell: boolean, source: string, resolved: string | undefined }}
 * @throws {Error} when an explicitly configured absolute path does not exist.
 */
export function resolveCodexCommand(configured = 'codex') {
  const explicit = configured !== undefined && configured !== null && configured.length > 0 ? configured : 'codex'
  const looksLikePath = isAbsolute(explicit) || explicit.includes('/') || explicit.includes('\\')
  let candidate
  if (looksLikePath) {
    if (!existsSync(explicit)) throw new Error(`configured codex executable does not exist: ${explicit}`)
    candidate = explicit
  } else {
    candidate = findOnPath(explicit)
  }

  if (candidate === undefined) {
    // Nothing resolvable ahead of time: let the platform search once more at spawn time.
    return { command: explicit, prefixArgs: [], shell: IS_WINDOWS, source: 'unresolved', resolved: undefined }
  }

  const lower = candidate.toLowerCase()
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    const native = nativeBinaryBehindShim(candidate)
    if (native !== undefined) {
      return { command: native, prefixArgs: [], shell: false, source: 'npm-shim-native', resolved: native }
    }
    return { command: process.execPath, prefixArgs: [candidate], shell: false, source: 'node-entry', resolved: candidate }
  }
  if (lower.endsWith('.exe')) {
    return { command: candidate, prefixArgs: [], shell: false, source: 'native', resolved: candidate }
  }
  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
    const native = nativeBinaryBehindShim(candidate)
    if (native !== undefined) {
      return { command: native, prefixArgs: [], shell: false, source: 'npm-shim-native', resolved: native }
    }
    return {
      command: process.env.ComSpec ?? 'cmd.exe',
      prefixArgs: ['/d', '/s', '/c', `"${candidate}"`],
      shell: false,
      source: 'cmd-shim',
      resolved: candidate,
    }
  }
  return { command: candidate, prefixArgs: [], shell: false, source: 'native', resolved: candidate }
}

/**
 * Report the version banner of a resolved Codex CLI, used by the self-test and by
 * startup diagnostics.
 * @param {string} command configured command.
 * @returns {string | undefined} first stdout line, or undefined when the probe fails.
 */
export function probeCodexVersion(command) {
  try {
    const plan = resolveCodexCommand(command)
    const result = spawnSync(plan.command, [...plan.prefixArgs, '--version'], {
      shell: plan.shell,
      encoding: 'utf8',
      timeout: 20_000,
      windowsHide: true,
    })
    const text = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
    return text.length > 0 ? text.split(/\r?\n/u)[0] : undefined
  } catch {
    return undefined
  }
}
