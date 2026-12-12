/**
 * Self-test: drive the provider module directly, without a DSH host.
 *
 * It builds the real adapter against a real `codex app-server`, runs two turns
 * over ONE thread, and asserts:
 *
 *   1. the second turn can quote the first turn's content (context is continuous),
 *   2. `thread/resume` returns a non-empty `turns` array containing the
 *      agent messages (so history really lives in Codex's store),
 *   3. the rollout file reported by the app-server exists and is readable.
 *
 * A temporary `CODEX_HOME` and a temporary workspace are used, so the run never
 * touches the user's real `~/.codex` or any existing DSH configuration.
 *
 * Usage:
 *   node scripts/selftest.mjs [--keep] [--model <id>] [--command <path>]
 */

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { CodexAppAdapter, extractUserText, mapTokenUsage } from '../lib/adapter.js'
import { CodexAppServer } from '../lib/app-server.js'
import { createSessionLog, stripLongPathPrefix, THREAD_RECORD_TYPE } from '../lib/binding.js'
import { probeCodexVersion, resolveCodexCommand } from '../lib/codex-command.js'
import { CodexSupervisor } from '../lib/supervisor.js'

// --------------------------------------------------------------- test harness

let failures = 0
let checks = 0

/**
 * Assert one condition and print the outcome.
 * @param {boolean} condition asserted condition.
 * @param {string} label human-readable check name.
 * @param {unknown} [detail] extra evidence printed on failure.
 */
function check(condition, label, detail) {
  checks += 1
  if (condition) {
    console.log(`  ok   ${label}`)
    return
  }
  failures += 1
  console.log(`  FAIL ${label}${detail === undefined ? '' : ` — ${String(detail)}`}`)
}

/** Print a section header. */
function section(title) {
  console.log(`\n== ${title}`)
}

// --------------------------------------------------------------------- setup

const args = process.argv.slice(2)
const keep = args.includes('--keep')
const modelArg = args.includes('--model') ? args[args.indexOf('--model') + 1] : undefined
const commandArg = args.includes('--command') ? args[args.indexOf('--command') + 1] : undefined

const workRoot = mkdtempSync(join(tmpdir(), 'dsh-codex-app-selftest-'))
const codexHome = join(workRoot, 'codex-home')
const workspace = join(workRoot, 'workspace')
mkdirSync(codexHome, { recursive: true })
mkdirSync(workspace, { recursive: true })

// Codex reads provider/model/auth configuration from CODEX_HOME. The self-test
// keeps its own throwaway home (so it never writes into the user's real
// ~/.codex) but seeds it with the current configuration and credentials so the
// app-server can actually reach a model. Missing files are simply skipped.
const sourceCodexHome = process.env.CODEX_HOME ?? join(homedir(), '.codex')
const SEEDED_FILES = ['config.toml', 'auth.json', 'models_cache.json', 'magpie-models.json', 'AGENTS.md', 'hooks.json']
const seeded = []
for (const file of SEEDED_FILES) {
  const from = join(sourceCodexHome, file)
  if (!existsSync(from)) continue
  try {
    copyFileSync(from, join(codexHome, file))
    seeded.push(file)
  } catch {
    // A locked or unreadable source file is not fatal: the app-server reports it.
  }
}

console.log('dsh-codex-app-provider self-test')
console.log(`  node        ${process.version}`)
console.log(`  platform    ${process.platform}-${process.arch}`)
console.log(`  temp root   ${workRoot}`)
console.log(`  CODEX_HOME  ${codexHome}`)
console.log(`  seeded from ${sourceCodexHome}`)
console.log(`  seeded      ${seeded.join(', ') || '(none)'}`)
console.log(`  workspace   ${workspace}`)

const invocation = resolveCodexCommand(commandArg ?? 'codex')
console.log(`  codex       ${invocation.command}${invocation.prefixArgs.length > 0 ? ` ${invocation.prefixArgs.join(' ')}` : ''}`)
console.log(`  source      ${invocation.source}`)
const version = probeCodexVersion(commandArg ?? 'codex')
console.log(`  version     ${version ?? 'unknown'}`)

/** A minimal in-memory DSH session log with the host's plugin-record semantics. */
function createFakeSession(id, cwd) {
  const events = []
  return {
    id,
    header: { cwd },
    get events() { return events },
    snapshotEvents: () => events.slice(),
    /** Mirrors the host's `Session.append` shape closely enough for record scans. */
    appendEvent(type, data) {
      events.push({ type, seq: events.length, time: Date.now(), data })
    },
  }
}

// The adapter talks to the host only through these three seams; the fake
// session log implements the plugin-record protocol the real host provides.
const appended = []
const sessionLog = createSessionLog({
  appendRecord: (session, type, data) => {
    appended.push({ type, data })
    session.appendEvent(type, data)
    return session.events.length - 1
  },
  readRecord: event => (event?.type?.startsWith('plugin:') === true ? { type: event.type, data: event.data } : undefined),
  logger: { warn: message => console.log(`  warn ${message}`) },
})

const session = createFakeSession('selftest-session', workspace)
const supervisor = new CodexSupervisor({
  logger: {
    debug: message => console.log(`  dbg  ${message}`),
    warn: message => console.log(`  warn ${message}`),
  },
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
  command: commandArg ?? 'codex',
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

const adapter = new CodexAppAdapter({
  config,
  supervisor,
  sessionLog,
  logger: {
    debug: message => console.log(`  dbg  ${message}`),
    warn: message => console.log(`  warn ${message}`),
  },
  resolveSession: () => session,
  resolveAgent: () => undefined,
  describeSession: () => ({ events: session.events, sandboxMode: 'read-only', approvalPolicy: 'never' }),
  resolveCwd: () => workspace,
})

/**
 * Run one synthetic DSH request through the adapter and collect its chunks.
 * @param {string} text the human message for this turn.
 * @param {string} model model id.
 * @returns {Promise<{ text: string, reasoning: string, usage: any, finish: any, chunks: any[] }>} the projection.
 */
async function runTurn(text, model) {
  const controller = new AbortController()
  const chunks = []
  for await (const chunk of adapter.stream({
    provider: 'codex-app',
    model,
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'You are a terse test assistant.' }] },
      { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
    ],
    sessionId: 'selftest-session',
    signal: controller.signal,
  })) {
    chunks.push(chunk)
  }
  const text2 = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  const reasoning = chunks.filter(c => c.type === 'reasoning-delta').map(c => c.text).join('')
  return {
    text: text2,
    reasoning,
    usage: chunks.find(c => c.type === 'usage')?.usage,
    finish: chunks.find(c => c.type === 'finish')?.reason,
    chunks,
  }
}

let exitCode = 0
try {
  section('unit checks (no process)')
  const mapped = mapTokenUsage({
    last: { totalTokens: 100, inputTokens: 90, cachedInputTokens: 40, cacheWriteInputTokens: 5, outputTokens: 10, reasoningOutputTokens: 4 },
    total: { totalTokens: 100, inputTokens: 90, cachedInputTokens: 40, cacheWriteInputTokens: 5, outputTokens: 10, reasoningOutputTokens: 4 },
    modelContextWindow: 475000,
  })
  check(mapped.usage?.inputTokens === 45, 'usage: uncached input is derived (90 - 40 - 5 = 45)', JSON.stringify(mapped.usage))
  check(mapped.usage?.cacheReadTokens === 40, 'usage: cached input maps to cacheReadTokens')
  check(mapped.usage?.cacheWriteTokens === 5, 'usage: cache write maps to cacheWriteTokens')
  check(mapped.usage?.reasoningTokens === 4, 'usage: reasoning output maps to reasoningTokens')
  check(mapped.contextWindow === 475000, 'usage: modelContextWindow is surfaced')
  check(extractUserText([
    { role: 'user', content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } },
    { role: 'user', content: [{ type: 'text', text: 'injected context' }], source: { kind: 'runtime-context' } },
  ]) === 'first', 'request projection: runtime-context injections are not forwarded')
  check(extractUserText([
    { role: 'user', content: [{ type: 'text', text: 'the real task' }], source: { kind: 'user' } },
    { role: 'user', content: [{ type: 'text', text: '<skill catalog>' }], source: { kind: 'skill-catalog', form: 'catalog' } },
  ]) === 'the real task', 'request projection: a trailing skill-catalog injection does not replace the task')
  const leadBug = [
    { role: 'user', content: [{ type: 'text', text: 'Say exactly: PING-OK' }], source: { kind: 'user' } },
    { role: 'user', content: [{ type: 'text', text: '<system-reminder>\nA skill is a reusable set of task-specific instructions.\n<available_skills>…</available_skills>' }] },
  ]
  check(extractUserText(leadBug) === 'Say exactly: PING-OK',
    'request projection: a source-less <system-reminder> skill list never becomes the prompt',
    JSON.stringify(extractUserText(leadBug)))
  check(extractUserText(leadBug, { allowInjected: true }) === 'Say exactly: PING-OK',
    'request projection: the fallback path also rejects <…> system blocks')
  check(extractUserText([
    { role: 'user', content: [{ type: 'text', text: 'Generate a title' }], source: { kind: 'dsh-session-title-llm' } },
  ], { allowInjected: true }) === 'Generate a title', 'request projection: auxiliary calls accept their own prompt kind')
  check(stripLongPathPrefix('\\\\?\\C:\\x\\y.jsonl') === 'C:\\x\\y.jsonl', 'rollout path: long-path prefix is stripped')

  section('codex app-server handshake')
  const server = await supervisor.acquire()
  check(server.alive, 'app-server is alive after initialize')

  const catalog = await adapter.listModels('codex-app')
  check(catalog.length > 0, 'model/list returned at least one model', JSON.stringify(catalog.map(m => m.id)))
  const model = modelArg ?? catalog[0]?.id
  check(typeof model === 'string' && model.length > 0, 'a model id is available', String(model))
  console.log(`  model       ${model}`)

  const info = await adapter.resolveModel('codex-app', model)
  check(Number.isSafeInteger(info.context?.contextWindow) && info.context.contextWindow > 0,
    'resolveModel reports a positive contextWindow (prevents the 1e6 default)',
    JSON.stringify(info.context))
  check(info.provider === 'codex-app' && info.id === model, 'resolveModel preserves provider/id')

  section('turn 1 — establish context')
  const first = await runTurn('Reply with exactly this token and nothing else: SELFTEST-ALPHA-7Q.', model)
  console.log(`  finish      ${JSON.stringify(first.finish)}`)
  console.log(`  text        ${JSON.stringify(first.text)}`)
  console.log(`  reasoning   ${first.reasoning.length} chars`)
  console.log(`  usage       ${JSON.stringify(first.usage)}`)
  check(first.finish?.kind === 'stop', 'turn 1 finished with a stop reason', JSON.stringify(first.finish))
  check(first.text.length > 0, 'turn 1 streamed assistant text')
  check(first.text.includes('SELFTEST-ALPHA-7Q'), 'turn 1 echoed the requested token', JSON.stringify(first.text))
  check(first.chunks.some(c => c.type === 'block-end' && c.block.type === 'text'), 'turn 1 closed its text block')
  check(first.usage !== undefined, 'turn 1 reported token usage')

  const boundAfterFirst = appended.filter(record => record.type === THREAD_RECORD_TYPE)
  check(boundAfterFirst.length >= 1, 'a thread binding was committed to the session log')
  const threadId = boundAfterFirst.at(-1)?.data?.threadId
  check(typeof threadId === 'string' && threadId.length > 0, 'the committed binding carries a thread id', String(threadId))
  console.log(`  threadId    ${threadId}`)

  section('turn 2 — prove context continuity')
  const second = await runTurn('Which exact token did you reply with in my previous message? Answer with only that token.', model)
  console.log(`  finish      ${JSON.stringify(second.finish)}`)
  console.log(`  text        ${JSON.stringify(second.text)}`)
  check(second.finish?.kind === 'stop', 'turn 2 finished with a stop reason', JSON.stringify(second.finish))
  check(second.text.includes('SELFTEST-ALPHA-7Q'),
    'turn 2 recalled turn 1 content (context is continuous over one Codex thread)',
    JSON.stringify(second.text))

  const bindings = appended.filter(record => record.type === THREAD_RECORD_TYPE)
  const distinctThreads = new Set(bindings.map(record => record.data.threadId))
  check(distinctThreads.size === 1,
    'both turns used the same Codex thread (no per-request process or thread)',
    JSON.stringify([...distinctThreads]))

  section('thread/resume — history lives in Codex')
  const resumed = await server.request('thread/resume', { threadId }, { timeoutMs: 120_000 })
  const turns = resumed?.thread?.turns ?? []
  check(Array.isArray(turns) && turns.length >= 2, 'thread/resume returned at least two turns', String(turns.length))
  const agentTexts = turns.flatMap(turn => (turn.items ?? []).filter(item => item.type === 'agentMessage').map(item => item.text))
  console.log(`  agent texts ${JSON.stringify(agentTexts)}`)
  check(agentTexts.some(text => typeof text === 'string' && text.includes('SELFTEST-ALPHA-7Q')),
    'thread/resume exposes the agent messages written by both turns')

  section('rollout file — visible to the Codex desktop app and CLI')
  const rolloutPath = stripLongPathPrefix(resumed?.thread?.path) ?? boundAfterFirst.at(-1)?.data?.rolloutPath
  check(typeof rolloutPath === 'string' && rolloutPath.length > 0, 'the app-server reported a rollout path', String(rolloutPath))
  if (typeof rolloutPath === 'string' && rolloutPath.length > 0) {
    console.log(`  rollout     ${rolloutPath}`)
    check(existsSync(rolloutPath), 'the rollout file exists on disk')
    if (existsSync(rolloutPath)) {
      const size = statSync(rolloutPath).size
      check(size > 0, 'the rollout file is non-empty', `${size} bytes`)
      const body = readFileSync(rolloutPath, 'utf8')
      check(body.includes(threadId), 'the rollout file records the thread id')
      check(body.includes('SELFTEST-ALPHA-7Q'), 'the rollout file contains the conversation text')
    }
  }

  section('session log payloads')
  const turnRecords = appended.filter(record => record.type === 'plugin:codex-app/turn')
  check(turnRecords.length >= 2, 'turn lifecycle records were committed', String(turnRecords.length))
  check(turnRecords.some(record => record.data.phase === 'completed' && record.data.status === 'completed'),
    'a completed turn record exists')
  const threadRecords = appended.filter(record => record.type === THREAD_RECORD_TYPE)
  check(threadRecords.every(record => record.data.version === 1), 'every binding record is versioned')
  const leaked = threadRecords.some(record => JSON.stringify(record.data).includes('SELFTEST-ALPHA-7Q'))
  check(!leaked, 'no conversation text is stored in the DSH session log (only the thread mapping)')

  await supervisor.dispose()
  check(!supervisor.connected, 'supervisor released the process on dispose')
} catch (error) {
  failures += 1
  console.error('\nself-test aborted:', error)
  console.error(error?.stack ?? '')
} finally {
  await supervisor.dispose().catch(() => {})
  if (keep) {
    console.log(`\ntemp root kept: ${workRoot}`)
  } else {
    rmSync(workRoot, { recursive: true, force: true })
  }
  console.log(`\n${checks - failures}/${checks} checks passed`)
  if (failures > 0) exitCode = 1
  console.log(failures === 0 ? 'SELFTEST PASS' : `SELFTEST FAIL (${failures} failing checks)`)
  process.exitCode = exitCode
}
