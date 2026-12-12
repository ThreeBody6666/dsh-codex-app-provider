/**
 * Resilience self-test: crash recovery, abort/interrupt, and approval mapping.
 *
 * These are the behaviors that cannot be proven by a clean happy-path turn:
 *
 *   - killing the shared app-server must not lose the session: the supervisor
 *     must spawn a replacement and the bound Codex thread must still resume,
 *   - an aborted DSH signal must reach `turn/interrupt` and settle the stream as
 *     an aborted finish,
 *   - the DSH permission mode must select the Codex sandbox/approval policy.
 *
 * Usage:
 *   node scripts/resilience.mjs [--keep]
 */

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { CodexAppAdapter } from '../lib/adapter.js'
import { CodexAppServer } from '../lib/app-server.js'
import { createSessionLog, THREAD_RECORD_TYPE } from '../lib/binding.js'
import { probeCodexVersion, resolveCodexCommand } from '../lib/codex-command.js'
import { askForApprovalFor, decisionFromOutcome, sandboxPolicyFor, effectiveSandboxMode, effectiveApprovalPolicy } from '../lib/policy.js'
import { CodexSupervisor } from '../lib/supervisor.js'

let checks = 0
let failures = 0
const check = (condition, label, detail) => {
  checks += 1
  if (condition) console.log(`  ok   ${label}`)
  else { failures += 1; console.log(`  FAIL ${label}${detail === undefined ? '' : ` — ${String(detail)}`}`) }
}
const section = title => console.log(`\n== ${title}`)

const workRoot = mkdtempSync(join(tmpdir(), 'dsh-codex-app-resilience-'))
const codexHome = join(workRoot, 'codex-home')
const workspace = join(workRoot, 'workspace')
mkdirSync(codexHome, { recursive: true })
mkdirSync(workspace, { recursive: true })
const sourceCodexHome = process.env.CODEX_HOME ?? join(homedir(), '.codex')
for (const file of ['config.toml', 'auth.json', 'models_cache.json', 'magpie-models.json']) {
  const from = join(sourceCodexHome, file)
  if (existsSync(from)) copyFileSync(from, join(codexHome, file))
}

const invocation = resolveCodexCommand('codex')
console.log('dsh-codex-app-provider resilience test')
console.log(`  codex   ${invocation.command}`)
console.log(`  version ${probeCodexVersion('codex') ?? 'unknown'}`)
console.log(`  root    ${workRoot}`)

const appended = []
const makeSession = (id) => {
  const events = []
  return {
    id,
    header: { cwd: workspace },
    get events() { return events },
    snapshotEvents: () => events.slice(),
    appendEvent: (type, data) => events.push({ type, seq: events.length, time: Date.now(), data }),
  }
}

const sessionLog = createSessionLog({
  appendRecord: (session, type, data) => {
    appended.push({ session: session?.id, type, data })
    session.appendEvent(type, data)
  },
  readRecord: event => (event?.type?.startsWith('plugin:') === true ? { type: event.type, data: event.data } : undefined),
  logger: { warn: message => console.log(`  warn ${message}`) },
})

const makeSupervisor = () => new CodexSupervisor({
  logger: { debug: () => {}, warn: message => console.log(`  warn ${message}`) },
  create: () => new CodexAppServer({
    command: invocation.command,
    prefixArgs: invocation.prefixArgs,
    shell: invocation.shell,
    cwd: workspace,
    env: { ...process.env, CODEX_HOME: codexHome },
    logger: { debug: () => {}, warn: message => console.log(`  warn ${message}`) },
    startupTimeoutMs: 60_000,
    requestTimeoutMs: 180_000,
  }),
})

const config = {
  command: 'codex',
  codexHome,
  cwd: workspace,
  displayName: 'Codex (App Server)',
  defaultContextWindow: 200_000,
  maxOutputTokens: 0,
  startupTimeoutMs: 60_000,
  requestTimeoutMs: 180_000,
  shutdownGraceMs: 3_000,
  recordLimitBytes: 8192,
  sandboxMode: 'read-only',
  approvalPolicy: 'never',
}

let supervisor = makeSupervisor()
let session = makeSession('resilience-session')
let modeState = { sandboxMode: 'read-only', approvalPolicy: 'never' }
const makeAdapter = () => new CodexAppAdapter({
  config,
  supervisor,
  sessionLog,
  logger: { debug: () => {}, warn: message => console.log(`  warn ${message}`) },
  resolveSession: () => session,
  resolveAgent: () => undefined,
  describeSession: () => ({ events: session.events, ...modeState }),
  resolveCwd: () => workspace,
})

let adapter = makeAdapter()

async function run(text, { signal, model } = {}) {
  const chunks = []
  for await (const chunk of adapter.stream({
    provider: 'codex-app',
    model: model ?? 'aihub/gpt-6.2-astra',
    messages: [{ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }],
    sessionId: session.id,
    ...signal === undefined ? {} : { signal },
  })) chunks.push(chunk)
  return {
    text: chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''),
    finish: chunks.find(c => c.type === 'finish')?.reason,
    chunks,
  }
}

let exitCode = 0
try {
  section('policy mapping')
  check(sandboxPolicyFor('read-only', workspace).type === 'readOnly', 'read-only → readOnly sandbox')
  check(sandboxPolicyFor('workspace-write', workspace).type === 'workspaceWrite', 'workspace-write → workspaceWrite sandbox')
  check(sandboxPolicyFor('danger-full-access', workspace).type === 'dangerFullAccess', 'danger-full-access → dangerFullAccess sandbox')
  check(sandboxPolicyFor('workspace-write', workspace).writableRoots[0] === workspace, 'workspace-write names the session root')
  check(askForApprovalFor('never') === 'never' && askForApprovalFor('ask') === 'on-request', 'approval policy maps to AskForApproval')
  check(decisionFromOutcome('allowed-once') === 'accept', 'allowed-once → accept')
  check(decisionFromOutcome('rejected') === 'decline', 'rejected → decline')
  check(decisionFromOutcome('cancelled') === 'cancel', 'cancelled → cancel')
  check(decisionFromOutcome('unavailable') === 'decline', 'unavailable fails closed → decline')
  check(effectiveSandboxMode({ events: [{ type: 'sandbox/mode', data: { mode: 'danger-full-access' } }] }, 'inherit') === 'danger-full-access',
    'session sandbox/mode log selects the mode')
  check(effectiveApprovalPolicy({ events: [{ type: 'approval/policy', data: { policy: 'never' } }] }, 'inherit') === 'never',
    'session approval/policy log selects the policy')

  section('turn 1 — baseline')
  const first = await run('Reply with exactly: RESILIENT-ONE. Nothing else.')
  check(first.text.includes('RESILIENT-ONE'), 'baseline turn answered', JSON.stringify(first.text))
  const threadId = appended.filter(r => r.type === THREAD_RECORD_TYPE).at(-1)?.data?.threadId
  check(typeof threadId === 'string', 'a thread was bound', String(threadId))

  section('crash recovery — kill the child, keep the session')
  const beforeSpawn = supervisor.spawnCount
  const victim = await supervisor.acquire()
  const victimPid = victim.pid
  check(typeof victimPid === 'number' && victimPid > 0, 'the live child exposes its pid', String(victimPid))
  try { process.kill(victimPid, 'SIGKILL') } catch (error) { console.log(`  warn kill failed: ${String(error)}`) }
  await new Promise(r => setTimeout(r, 1000))
  check(!victim.alive, 'the killed child reports itself as not alive')
  check(supervisor.spawnCount === beforeSpawn, 'no eager restart (lazy recovery)')
  const afterCrash = await run('Reply with exactly: RESILIENT-TWO. Nothing else.')
  check(supervisor.spawnCount > beforeSpawn, 'a replacement process was spawned on demand', String(supervisor.spawnCount))
  check(afterCrash.text.includes('RESILIENT-TWO'), 'the turn succeeded after the crash', JSON.stringify(afterCrash.text))
  const threadAfterCrash = appended.filter(r => r.type === THREAD_RECORD_TYPE).at(-1)?.data?.threadId
  check(threadAfterCrash === threadId, 'the same Codex thread survived the process crash', `${threadId} → ${threadAfterCrash}`)
  check(afterCrash.text.includes('RESILIENT-ONE') === false, 'the crash did not fabricate history')

  section('abort → turn/interrupt')
  const controller = new AbortController()
  const longRun = run('Count slowly from 1 to 200, one number per line.', { signal: controller.signal })
  setTimeout(() => controller.abort(), 1200)
  const aborted = await longRun
  check(aborted.finish?.kind === 'aborted', 'the aborted turn settled as an aborted finish', JSON.stringify(aborted.finish))
  const interruptedRecord = appended.filter(r => r.type === 'plugin:codex-app/turn').at(-1)
  check(interruptedRecord?.data?.status === 'interrupted', 'an interrupted turn record was committed', JSON.stringify(interruptedRecord?.data))

  section('approval mapping — read-only declines')
  const readOnlyAdapter = new CodexAppAdapter({
    config: { ...config, sandboxMode: 'inherit', approvalPolicy: 'never' },
    supervisor,
    sessionLog,
    logger: { debug: () => {} },
    resolveSession: () => session,
    resolveAgent: () => undefined,
    describeSession: () => ({ events: [], sandboxMode: 'read-only', approvalPolicy: 'never' }),
    resolveCwd: () => workspace,
  })
  const decline = await readOnlyAdapter.handleServerRequest(
    { id: 1, method: 'item/commandExecution/requestApproval', params: { command: 'rm -rf /', itemId: 'i1' } },
    { session, agent: undefined, approvalPolicy: 'never', threadId, signal: undefined },
  )
  check(decline.decision === 'decline', 'read-only session declines command execution', JSON.stringify(decline))

  const writeAdapter = new CodexAppAdapter({
    config: { ...config, sandboxMode: 'inherit', approvalPolicy: 'never' },
    supervisor,
    sessionLog,
    logger: { debug: () => {} },
    resolveSession: () => session,
    resolveAgent: () => undefined,
    describeSession: () => ({ events: [], sandboxMode: 'workspace-write', approvalPolicy: 'never' }),
    resolveCwd: () => workspace,
  })
  const accept = await writeAdapter.handleServerRequest(
    { id: 2, method: 'item/fileChange/requestApproval', params: { fileChanges: { 'a.txt': {} }, itemId: 'i2' } },
    { session, agent: undefined, approvalPolicy: 'never', threadId, signal: undefined },
  )
  check(accept.decision === 'accept', 'workspace-write + never accepts file changes', JSON.stringify(accept))

  section('server request coverage')
  const userInput = await writeAdapter.handleServerRequest(
    { id: 3, method: 'item/tool/requestUserInput', params: { questions: [] } },
    { session, agent: undefined, approvalPolicy: 'never', threadId, signal: undefined },
  )
  check(userInput !== undefined && typeof userInput === 'object' && 'answers' in userInput, 'tool user-input requests are answered')
  const elicitation = await writeAdapter.handleServerRequest(
    { id: 4, method: 'mcpServer/elicitation/request', params: {} },
    { session, agent: undefined, approvalPolicy: 'never', threadId, signal: undefined },
  )
  check(elicitation.action === 'decline', 'MCP elicitation is declined')
  const unknown = await writeAdapter.handleServerRequest(
    { id: 5, method: 'some/unknown', params: {} },
    { session, agent: undefined, approvalPolicy: 'never', threadId, signal: undefined },
  )
  check(typeof unknown.__rpcError === 'string', 'unknown server requests produce a JSON-RPC error result')
  const approvalRecords = appended.filter(r => r.type === 'plugin:codex-app/approval')
  check(approvalRecords.length >= 2, 'approval interactions were committed to the session log', String(approvalRecords.length))
  check(approvalRecords.every(r => r.data.phase === 'requested' || r.data.phase === 'resolved'), 'approval records carry a phase')

  await supervisor.dispose()
  check(!supervisor.connected, 'dispose released the process')
} catch (error) {
  failures += 1
  console.error('\nresilience test aborted:', error)
  console.error(error?.stack ?? '')
} finally {
  await supervisor.dispose().catch(() => {})
  if (!process.argv.includes('--keep')) rmSync(workRoot, { recursive: true, force: true })
  console.log(`\n${checks - failures}/${checks} checks passed`)
  console.log(failures === 0 ? 'RESILIENCE PASS' : `RESILIENCE FAIL (${failures})`)
  process.exitCode = failures === 0 ? 0 : 1
}
