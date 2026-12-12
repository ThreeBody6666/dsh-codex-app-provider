import { CodexAppAdapter } from '../lib/adapter.js'
import { CodexAppServer } from '../lib/app-server.js'
import { createSessionLog } from '../lib/binding.js'
import { resolveCodexCommand } from '../lib/codex-command.js'
import { CodexSupervisor } from '../lib/supervisor.js'

const workspace = 'F:\\AI\\tmp'
const invocation = resolveCodexCommand('codex')
const events = []
const session = {
  id: 'activity-check',
  header: { cwd: workspace },
  snapshotEvents: () => events.slice(),
  appendEvent(type, data) { events.push({ type, seq: events.length, time: Date.now(), data }) },
}
const sessionLog = createSessionLog({
  appendRecord: (s, type, data) => { s.appendEvent(type, data); return s.snapshotEvents().length - 1 },
  readRecord: event => (event?.type?.startsWith('plugin:') ? { type: event.type, data: event.data } : undefined),
  logger: { warn: () => {} },
})
const supervisor = new CodexSupervisor({
  logger: { debug: () => {}, warn: m => console.warn(m) },
  create: () => new CodexAppServer({
    command: invocation.command,
    prefixArgs: invocation.prefixArgs,
    shell: invocation.shell,
    cwd: workspace,
    env: { ...process.env, CODEX_HOME: 'C:\\Users\\Lenovo\\.codex' },
    logger: { debug: () => {}, warn: m => console.warn(m) },
    startupTimeoutMs: 60000,
    requestTimeoutMs: 300000,
  }),
})
const config = {
  command: 'codex', codexHome: 'C:\\Users\\Lenovo\\.codex', cwd: workspace,
  displayName: 'Codex', defaultContextWindow: 200000, maxOutputTokens: 0,
  startupTimeoutMs: 60000, requestTimeoutMs: 300000, shutdownGraceMs: 3000,
  recordLimitBytes: 8192, sandboxMode: 'danger-full-access', approvalPolicy: 'never',
}
const adapter = new CodexAppAdapter({
  config, supervisor, sessionLog,
  logger: { debug: () => {}, warn: m => console.warn(m) },
  resolveSession: () => session,
  resolveAgent: () => undefined,
  describeSession: () => ({ events, sandboxMode: 'danger-full-access', approvalPolicy: 'never' }),
  resolveCwd: () => workspace,
})
const controller = new AbortController()
const seen = []
try {
  for await (const chunk of adapter.stream({
    provider: 'codex-app', model: 'xingchiapi/gpt-6.1-sol', reasoningEffort: 'low',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Run the shell command: echo ACTIVITY-OK. Then reply DONE.' }], source: { kind: 'user' } }],
    sessionId: 'activity-check', signal: controller.signal,
  })) {
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
      seen.push(`${chunk.type}@${chunk.index}:${JSON.stringify(chunk.text.slice(0, 80))}`)
    } else if (chunk.type === 'block-start' || chunk.type === 'block-end') {
      seen.push(`${chunk.type}@${chunk.index}`)
    } else if (chunk.type === 'finish') {
      seen.push(`finish:${JSON.stringify(chunk.reason)}`)
    }
  }
} finally {
  await supervisor.dispose()
}
console.log(seen.join('\n'))