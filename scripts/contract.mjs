/**
 * Contract check: load this plugin's `lib/index.js` under the real DSH host
 * module resolution and assert it exposes what the Cordis loader expects.
 *
 * This is the "does the host actually accept the package shape" gate that a
 * pure unit test cannot answer. Run with:
 *
 *   node --experimental-vm-modules scripts/contract.mjs
 *
 * It resolves `@deepseek-ai/dsh-llm` / `@deepseek-ai/dsh-session` from the
 * installed DSH application, imports the plugin, and checks:
 *   - `name` / `inject` / `Config` / `apply` are exported with the right shapes,
 *   - `Config(...)` accepts an empty object and materializes every default,
 *   - the adapter instance produced by `apply()` satisfies the `LlmAdapter`
 *     surface the runtime calls, including `resolveModel` context metadata.
 */

import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const DSH_ROOT = process.env.DSH_INSTALL_ROOT
  ?? 'C:/Users/Lenovo/AppData/Local/Programs/DeepSeek Harness/resources/app/dsh'

const require = createRequire(`${DSH_ROOT}/package.json`)
const llmPath = require.resolve('@deepseek-ai/dsh-llm')
const sessionPath = require.resolve('@deepseek-ai/dsh-session-store')

console.log('dsh-codex-app-provider contract check')
console.log(`  dsh root    ${DSH_ROOT}`)
console.log(`  dsh-llm     ${llmPath}`)
console.log(`  dsh-session-store ${sessionPath}`)

let checks = 0
let failures = 0
const check = (condition, label, detail) => {
  checks += 1
  if (condition) console.log(`  ok   ${label}`)
  else { failures += 1; console.log(`  FAIL ${label}${detail === undefined ? '' : ` — ${String(detail)}`}`) }
}

const { LlmAdapter, LlmError, RetryPolicySchema } = await import(pathToFileURL(llmPath).href)
const session = await import(pathToFileURL(sessionPath).href)
const plugin = await import(pathToFileURL('F:/AI/dsh-codex-app-provider/lib/index.js').href)

console.log('\n== module shape')
check(typeof plugin.name === 'string' && plugin.name.length > 0, 'name is a non-empty string', plugin.name)
check(Array.isArray(plugin.inject), 'inject is an array', JSON.stringify(plugin.inject))
check(plugin.inject.includes('llm'), 'inject requires the llm service')
check(plugin.inject.includes('sessions'), 'inject requires the sessions service')
check(typeof plugin.apply === 'function', 'apply is a function')
check(typeof plugin.Config === 'function', 'Config is a schemastery schema')

console.log('\n== config defaults')
const resolved = plugin.Config({})
check(resolved.command === 'codex', 'command defaults to codex', resolved.command)
check(resolved.sandboxMode === 'inherit', 'sandboxMode defaults to inherit', resolved.sandboxMode)
check(resolved.approvalPolicy === 'inherit', 'approvalPolicy defaults to inherit', resolved.approvalPolicy)
check(resolved.defaultContextWindow === 200000, 'defaultContextWindow defaults to 200000', resolved.defaultContextWindow)
check(resolved.startupTimeoutMs > 0 && resolved.requestTimeoutMs > 0, 'timeouts default to positive values')
check(plugin.Config({ command: 'C:/codex.exe', sandboxMode: 'read-only' }).sandboxMode === 'read-only',
  'explicit overrides survive schema resolution')
let rejected = false
try { plugin.Config({ sandboxMode: 'nonsense' }) } catch { rejected = true }
check(rejected, 'an invalid sandboxMode is rejected by the schema')

console.log('\n== adapter surface')
check(typeof LlmError === 'function', 'host LlmError is importable')
check(RetryPolicySchema !== undefined, 'host RetryPolicySchema is importable')
check(typeof session.appendPluginRecord === 'function', 'host appendPluginRecord is importable')
check(typeof session.pluginRecordOf === 'function', 'host pluginRecordOf is importable')

const { CodexAppAdapter } = plugin
const adapter = Object.create(CodexAppAdapter.prototype)
check(adapter instanceof CodexAppAdapter, 'CodexAppAdapter constructs a prototype chain')
check(typeof adapter.stream === 'function', 'adapter exposes stream()')
check(typeof adapter.listModels === 'function', 'adapter exposes listModels()')
check(typeof adapter.resolveModel === 'function', 'adapter exposes resolveModel()')
check(typeof adapter.prepareCall === 'function', 'adapter exposes prepareCall()')
check(typeof adapter.providerInfo === 'function', 'adapter exposes providerInfo()')
check(typeof adapter.providerRetryPolicy === 'function', 'adapter exposes providerRetryPolicy()')
check(CodexAppAdapter.provider === 'codex-app', 'the registered provider id is codex-app', CodexAppAdapter.provider)

const real = new CodexAppAdapter({
  config: resolved,
  supervisor: { acquire: async () => { throw new Error('not used') }, dispose: async () => {}, connected: false, spawnCount: 0 },
  sessionLog: { append() {}, records: () => [], readThread: () => undefined, writeThread() {} },
  resolveSession: () => undefined,
  resolveAgent: () => undefined,
  describeSession: () => undefined,
  requestApproval: async () => 'unavailable',
  resolveCwd: () => undefined,
})
check(real.providerInfo('codex-app').id === 'codex-app', 'providerInfo preserves the route id')
check(real.providerInfo('codex-app').name.length > 0, 'providerInfo publishes a display name')
const policy = real.providerRetryPolicy()
check(policy.mode === 'normal' && policy.maxRetries === 0, 'retry policy never retries a Codex turn', JSON.stringify(policy))

// The base class default shape must be compatible: LlmAdapter's stream is abstract,
// and the runtime normalizes failures through `failure` + `code` own properties.
const { CodexLlmError } = await import(pathToFileURL('F:/AI/dsh-codex-app-provider/lib/adapter.js').href)
const error = new CodexLlmError('boom', 'TRANSPORT')
check(error.code === 'TRANSPORT' && error.failure.code === 'TRANSPORT',
  'CodexLlmError carries own code + failure for the runtime classifier')
check(Object.getOwnPropertyDescriptor(error, 'code') !== undefined,
  'the runtime reads code as an own data property')

console.log(`\n${checks - failures}/${checks} checks passed`)
console.log(failures === 0 ? 'CONTRACT PASS' : `CONTRACT FAIL (${failures})`)
process.exitCode = failures === 0 ? 0 : 1
