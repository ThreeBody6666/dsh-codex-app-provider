/**
 * DSH `LlmAdapter` backed by one shared, long-lived `codex app-server`.
 *
 * A DSH session owns exactly one Codex thread. The thread id is committed to
 * the DSH session log as a plugin record (see `./binding.js`), so a restarted
 * DSH process resumes the same Codex thread instead of starting a new one —
 * and the transcript itself stays in Codex's own rollout file, never here.
 *
 * Wiring:
 *   - `thread/start` for a session's first turn,
 *   - `thread/resume` for every later turn (including after a DSH restart),
 *   - `turn/start` with only the newest human message,
 *   - `turn/interrupt` when the DSH abort signal fires.
 *
 * Notifications are projected onto DSH's `StreamChunk` vocabulary; Codex tool
 * items are recorded as session plugin records (they are executed inside Codex
 * and must not re-enter DSH's tool executor).
 *
 * @module dsh-codex-app-provider/adapter
 */

import { appendFileSync } from 'node:fs'
import { ITEM_RECORD_TYPE, TURN_RECORD_TYPE, stripLongPathPrefix } from './binding.js'
import {
  askForApprovalFor,
  decisionFromOutcome,
  effectiveApprovalPolicy,
  effectiveSandboxMode,
  sandboxPolicyFor,
} from './policy.js'

/** Stable provider-neutral failure codes this adapter raises. */
const CODES = Object.freeze({
  TRANSPORT: 'TRANSPORT',
  STREAM_CLOSED: 'STREAM_CLOSED',
  CODEX_TURN_FAILED: 'CODEX_TURN_FAILED',
  CODEX_PROTOCOL: 'CODEX_PROTOCOL',
  ABORTED: 'ABORTED',
})

/**
 * Error carrying a serializable DSH `LlmFailure` so the runtime keeps the
 * provider-neutral code instead of classifying everything as `UNKNOWN`.
 */
export class CodexLlmError extends Error {
  /**
   * @param {string} message human-readable failure.
   * @param {string} code provider-neutral failure code.
   * @param {Record<string, unknown>} [extra] additional failure facts.
   */
  constructor(message, code, extra = {}) {
    super(message)
    this.name = 'CodexLlmError'
    this.code = code
    this.failure = Object.freeze({ message, code, ...extra })
  }
}

/**
 * Map Codex `ThreadTokenUsage` onto DSH's disjoint token accounting.
 * @param {any} tokenUsage the `thread/tokenUsage/updated` payload.
 * @returns {{ usage: Record<string, number> | undefined, contextWindow: number | undefined }} mapped values.
 */
export function mapTokenUsage(tokenUsage) {
  if (tokenUsage === null || typeof tokenUsage !== 'object') return { usage: undefined, contextWindow: undefined }
  const contextWindow = Number.isSafeInteger(tokenUsage.modelContextWindow) && tokenUsage.modelContextWindow > 0
    ? tokenUsage.modelContextWindow
    : undefined
  const source = tokenUsage.last ?? tokenUsage.total
  if (source === null || typeof source !== 'object') return { usage: undefined, contextWindow }
  const number = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined)
  const input = number(source.inputTokens)
  const cached = number(source.cachedInputTokens) ?? 0
  const cacheWrite = number(source.cacheWriteInputTokens) ?? 0
  const output = number(source.outputTokens)
  if (input === undefined || output === undefined) return { usage: undefined, contextWindow }
  const reasoning = number(source.reasoningOutputTokens)
  const total = number(source.totalTokens) ?? input + output + cacheWrite
  return {
    usage: {
      inputTokens: Math.max(0, input - cached - cacheWrite),
      outputTokens: output,
      totalTokens: total,
      ...cached > 0 ? { cacheReadTokens: cached } : {},
      ...cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {},
      ...reasoning === undefined ? {} : { reasoningTokens: reasoning },
    },
    contextWindow,
  }
}

/**
 * Pull the newest human message out of an assembled DSH request.
 *
 * A loop-built request interleaves the system prompt with user-role *context
 * injections*: `runtime-context` (sandbox/approval snapshot), `skill-catalog`
 * (the whole `<system-reminder>` skill list), `skill-invocation`,
 * `agent-instructions`, and similar. Those are context for the model, not the
 * task, and forwarding the newest of them to Codex would replace the actual
 * request with a 47 KB skill list.
 *
 * Two independent guards, because the source kind is not always present:
 *   1. the direct path accepts only `source.kind === 'user'`;
 *   2. the fallback path additionally rejects any body that starts with `<`
 *      or carries the skill-catalog banner, since some DSH versions emit the
 *      injection with no `source` at all.
 *
 * @param {readonly any[]} messages DSH request messages, oldest first.
 * @param {{ allowInjected?: boolean }} [options] when true, a non-injection user-role text is accepted as a last resort (auxiliary one-shot calls).
 * @returns {string} the text to send as this turn's input.
 */
export function extractUserText(messages, options = {}) {
  const direct = takeUserText(messages, message => message?.source?.kind === 'user', 'banner')
  if (direct !== undefined) return direct
  if (options.allowInjected === true) {
    return takeUserText(messages, () => true, 'broad') ?? 'Continue.'
  }
  return 'Continue.'
}

/** Context kinds that describe DSH's own runtime rather than the user's request. */
const INJECTION_KINDS = new Set(['runtime-context', 'skill-catalog', 'skill-invocation', 'agent-instructions', 'system-prompt'])

/** Banners that identify a host-generated context block even when its `source` is missing. */
const INJECTION_BANNERS = ['<system-reminder>', 'A skill is a reusable set of task-specific instructions']

/**
 * Whether one message body is a host-generated context block rather than user prose.
 * @param {string} text candidate body.
 * @param {'banner' | 'broad'} mode `banner` rejects only known DSH context banners; `broad` also rejects any `<…>` block.
 * @returns {boolean} true when it looks like an injected block.
 */
export function looksLikeInjectedContext(text, mode = 'broad') {
  if (INJECTION_BANNERS.some(banner => text.includes(banner))) return true
  return mode === 'broad' && text.trimStart().startsWith('<')
}

/**
 * Return the newest user-role text accepted by `accept`.
 * @param {readonly any[]} messages request messages, oldest first.
 * @param {(message: any) => boolean} accept predicate over one message.
 * @param {'banner' | 'broad'} injectionMode which body heuristic applies.
 * @returns {string | undefined} the joined text, or undefined when none qualifies.
 */
function takeUserText(messages, accept, injectionMode) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    if (INJECTION_KINDS.has(message?.source?.kind)) continue
    if (!accept(message)) continue
    const parts = []
    for (const block of message.content ?? []) {
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
      else if (block?.type === 'image') parts.push('[image attachment omitted: this provider forwards text only]')
      else if (block?.type === 'file') parts.push('[file attachment omitted: this provider forwards text only]')
    }
    const text = parts.join('\n').trim()
    if (text.length === 0) continue
    if (looksLikeInjectedContext(text, injectionMode)) continue
    return text
  }
  return undefined
}

/** A pull-based queue over the notifications of one thread. */
function createThreadChannel(server, threadId) {
  const queue = []
  let wake
  let closed = false
  let closeError
  const push = (value) => {
    queue.push(value)
    const resume = wake
    wake = undefined
    resume?.()
  }
  const offNotification = server.onNotification((notification) => {
    const params = notification.params
    if (params === null || typeof params !== 'object') return
    if (params.threadId !== undefined && params.threadId !== threadId) return
    push({ kind: 'notification', ...notification })
  })
  const offClose = server.onClose((error) => {
    closed = true
    closeError = error
    const resume = wake
    wake = undefined
    resume?.()
  })
  return {
    /** @returns {Promise<any>} the next queued notification, or `{ kind: 'closed' }`. */
    async next() {
      while (true) {
        if (queue.length > 0) return queue.shift()
        if (closed) return { kind: 'closed', error: closeError }
        await new Promise((resolve) => { wake = resolve })
      }
    },
    close() {
      closed = true
      offNotification()
      offClose()
      const resume = wake
      wake = undefined
      resume?.()
    },
  }
}

/** Race one promise against an abort signal without leaking the listener. */
function withAbort(promise, signal) {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.resolve({ kind: 'abort' })
  let onAbort
  const abort = new Promise((resolve) => {
    onAbort = () => resolve({ kind: 'abort' })
    signal.addEventListener('abort', onAbort, { once: true })
  })
  return Promise.race([promise, abort]).finally(() => {
    signal.removeEventListener('abort', onAbort)
  })
}

/** DSH `LlmAdapter` implementation over the Codex app-server protocol. */
export class CodexAppAdapter {
  /** Provider route key this adapter serves. */
  static provider = 'codex-app'

  /**
   * @param {object} options adapter options.
   * @param {object} options.config resolved plugin configuration.
   * @param {import('./supervisor.js').CodexSupervisor} options.supervisor shared process owner.
   * @param {ReturnType<import('./binding.js').createSessionLog>} options.sessionLog durable session-log adapter.
   * @param {(sessionId: string | undefined) => any} [options.resolveSession] DSH session lookup.
   * @param {(sessionId: string | undefined) => any} [options.resolveAgent] DSH agent lookup (approval routing).
   * @param {(request: any) => Promise<string>} [options.requestApproval] DSH approval seam.
   * @param {(sessionId: string | undefined) => string | undefined} [options.resolveCwd] workspace lookup.
   * @param {object} [options.logger] optional logger.
   */
  constructor(options) {
    this.config = options.config
    this.supervisor = options.supervisor
    this.sessionLog = options.sessionLog
    this.resolveSession = options.resolveSession ?? (() => undefined)
    this.resolveAgent = options.resolveAgent ?? (() => undefined)
    this.describeSession = options.describeSession ?? (() => undefined)
    this.requestApproval = options.requestApproval
    this.userCwd = options.resolveCwd ?? (() => undefined)
    this.logger = options.logger
    /** @type {any[] | undefined} */
    this.modelCatalog = undefined
    /** @type {Map<string, number>} */
    this.contextWindows = new Map()
    /** @type {Map<string, string>} threadId → rollout path */
    this.rolloutPaths = new Map()
  }

  // ---------------------------------------------------------------- catalog

  /**
   * Describe the single provider route.
   * @param {string} provider registered route key.
   * @returns {{ id: string, name: string }} display metadata.
   */
  providerInfo(provider) {
    return { id: provider, name: this.config.displayName ?? 'Codex (App Server)' }
  }

  /**
   * A single Codex turn is not idempotent, so the adapter never asks for a retry.
   * @returns {Record<string, unknown>} the resolved retry policy.
   */
  providerRetryPolicy() {
    return Object.freeze({
      mode: 'normal',
      maxRetries: 0,
      retryableCodes: Object.freeze([]),
      initialDelayMs: 500,
      maxDelayMs: 10_000,
      jitterRatio: 0.1,
    })
  }

  /**
   * Load (and memoize) the app-server model catalog.
   * @param {AbortSignal} [signal] cancellation.
   * @returns {Promise<any[]>} raw Codex model entries.
   */
  async loadCatalog(signal) {
    if (this.modelCatalog !== undefined) return this.modelCatalog
    const server = await this.supervisor.acquire(signal)
    const response = await server.request('model/list', {}, { signal, timeoutMs: this.config.requestTimeoutMs })
    const data = Array.isArray(response?.data) ? response.data : []
    this.modelCatalog = data
    return data
  }

  /**
   * List every model the app-server advertises.
   * @param {string} provider registered route key.
   * @param {AbortSignal} [signal] cancellation.
   * @returns {Promise<any[]>} DSH catalog entries.
   */
  async listModels(provider, signal) {
    const data = await this.loadCatalog(signal)
    return data.flatMap((entry) => {
      const id = modelIdOf(entry)
      if (id === undefined) return []
      return [{
        provider,
        id,
        name: typeof entry.displayName === 'string' && entry.displayName.length > 0 ? entry.displayName : id,
        ...typeof entry.description === 'string' && entry.description.length > 0 ? { description: entry.description } : {},
        inputModalities: entry.inputModalities ?? ['text'],
      }]
    })
  }

  /**
   * Resolve exact metadata for one model id.
   * @param {string} provider registered route key.
   * @param {string} model exact model id.
   * @param {AbortSignal} [signal] cancellation.
   * @returns {Promise<Record<string, unknown>>} DSH model metadata.
   */
  async resolveModel(provider, model, signal) {
    const data = await this.loadCatalog(signal)
    const entry = data.find(candidate => modelIdOf(candidate) === model)
    const contextWindow = this.contextWindows.get(model) ?? this.config.defaultContextWindow
    const efforts = reasoningEffortsOf(entry)
    const defaultEffort = typeof entry?.defaultReasoningEffort === 'string' && entry.defaultReasoningEffort.length > 0
      ? entry.defaultReasoningEffort
      : undefined
    return {
      provider,
      id: model,
      name: typeof entry?.displayName === 'string' && entry.displayName.length > 0 ? entry.displayName : model,
      ...typeof entry?.description === 'string' && entry.description.length > 0 ? { description: entry.description } : {},
      inputModalities: entry?.inputModalities ?? ['text'],
      context: { contextWindow },
      ...this.config.maxOutputTokens > 0 ? { defaultMaxTokens: this.config.maxOutputTokens } : {},
      ...efforts.length === 0 ? {} : {
        reasoning: {
          efforts,
          ...efforts.some(effort => effort.id === defaultEffort) ? { defaultEffort } : {},
        },
      },
    }
  }

  /**
   * Bind model metadata and the eventual stream to one adapter generation.
   * @param {string} provider registered route key.
   * @param {string} model exact model id.
   * @param {AbortSignal} [signal] cancellation.
   * @returns {Promise<{ model: Record<string, unknown>, stream: (options: any) => AsyncIterable<any> }>} prepared call.
   */
  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: options => this.stream(options),
    }
  }

  // ----------------------------------------------------------------- stream

  /**
   * Stream one Codex turn as DSH chunks.
   * @param {any} options fully assembled DSH request.
   * @returns {AsyncGenerator<any>} the chunk stream.
   */
  async * stream(options) {
    const signal = options.signal
    const model = options.model
    const session = this.resolveSession(options.sessionId)

    // Auxiliary calls (session-title generation, compaction summaries, …) must
    // not touch the conversation's Codex thread. They run on a throwaway
    // ephemeral thread that Codex never persists.
    if (options.purpose !== undefined || options.sessionId === undefined) {
      yield* this.streamEphemeral(options, { model, signal })
      return
    }

    const cwd = this.workspaceFor(session)
    const server = await this.supervisor.acquire(signal)

    const descriptor = this.describeSession(session) ?? undefined
    const sandboxMode = effectiveSandboxMode(descriptor, this.config.sandboxMode)
    const approvalPolicy = effectiveApprovalPolicy(descriptor, this.config.approvalPolicy)

    if (process.env.DSH_CODEX_APP_DEBUG === '1') {
      const line = `[codex-app] request projection: ${describeMessages(options.messages ?? [])}`
      this.logger?.warn?.(line)
      if (process.env.DSH_CODEX_APP_DEBUG_FILE !== undefined) {
        try {
          appendFileSync(process.env.DSH_CODEX_APP_DEBUG_FILE, `${line}\n`)
        } catch {
          // Diagnostics only: never fail a model call over a log file.
        }
      }
    }
    const sandbox = sandboxPolicyFor(sandboxMode, cwd)
    const askForApproval = askForApprovalFor(approvalPolicy)

    const resolved = await this.ensureThread(server, { session, cwd, model, sandboxMode, askForApproval, signal })
    const { threadId, rolloutPath } = resolved

    this.sessionLog.writeThread(session, {
      sessionId: String(session?.id ?? options.sessionId ?? ''),
      threadId,
      cwd,
      model,
      ...rolloutPath === undefined ? {} : { rolloutPath },
      ...resolved.lastTurnId === undefined ? {} : { lastTurnId: resolved.lastTurnId },
      createdAt: Date.now(),
    })

    const agent = this.resolveAgent(options.sessionId)
    const offRequest = server.onServerRequest(request => this.handleServerRequest(request, {
      session,
      agent,
      approvalPolicy,
      threadId,
      signal,
    }))

    try {
      yield* this.runTurn(server, {
        threadId,
        cwd,
        model,
        sandbox,
        askForApproval,
        input: extractUserText(options.messages ?? []),
        session,
        agent,
        signal,
        reasoningEffort: options.reasoningEffort,
      })
    } finally {
      offRequest()
    }
  }

  /**
   * Run one auxiliary one-shot call on a throwaway Codex thread.
   *
   * Session-title generation and similar calls must never append to the
   * conversation's thread (they would show up as user turns in the desktop app)
   * and must never write a binding. Codex's `ephemeral: true` thread is exactly
   * that: a thread that is not persisted under `$CODEX_HOME/sessions`.
   * @param {any} options fully assembled DSH request.
   * @param {{ model: string, signal: AbortSignal | undefined }} context model and cancellation.
   * @returns {AsyncGenerator<any>} chunk stream.
   */
  async * streamEphemeral(options, context) {
    const { model, signal } = context
    const server = await this.supervisor.acquire(signal)
    const cwd = this.config.cwd ?? this.userCwd() ?? process.cwd()
    const started = await server.request('thread/start', {
      cwd,
      model,
      ephemeral: true,
      approvalPolicy: 'never',
      sandbox: 'read-only',
    }, { signal, timeoutMs: this.config.requestTimeoutMs })
    const threadId = started?.thread?.id
    if (typeof threadId !== 'string' || threadId.length === 0) {
      throw new CodexLlmError('codex app-server returned no ephemeral thread id', CODES.CODEX_PROTOCOL)
    }
    const offRequest = server.onServerRequest(request => this.handleServerRequest(request, {
      session: undefined,
      agent: undefined,
      approvalPolicy: 'never',
      threadId,
      signal,
    }))
    try {
      yield* this.runTurn(server, {
        threadId,
        cwd,
        model,
        sandbox: sandboxPolicyFor('read-only', cwd),
        askForApproval: 'never',
        input: extractUserText(options.messages ?? [], { allowInjected: true }),
        session: undefined,
        agent: undefined,
        signal,
        reasoningEffort: options.reasoningEffort,
      })
    } finally {
      offRequest()
      try {
        await server.request('thread/delete', { threadId }, { timeoutMs: 10_000 })
      } catch {
        // Best effort: an ephemeral thread leaves no persisted rollout anyway.
      }
    }
  }

  /** Resolve the absolute workspace a Codex thread runs in. */
  workspaceFor(session) {
    const headerCwd = session?.header?.cwd
    if (typeof headerCwd === 'string' && headerCwd.length > 0) return headerCwd
    const configured = this.config.cwd
    if (typeof configured === 'string' && configured.length > 0) return configured
    const userCwd = this.userCwd()
    if (typeof userCwd === 'string' && userCwd.length > 0) return userCwd
    return process.cwd()
  }

  /**
   * Return this session's Codex thread, resuming the bound one when possible.
   * @returns {Promise<{ threadId: string, rolloutPath: string | undefined, lastTurnId: string | undefined }>}
   */
  async ensureThread(server, context) {
    const { session, cwd, model, sandboxMode, askForApproval, signal } = context
    const binding = this.sessionLog.readThread(session)
    let lastTurnId = binding?.lastTurnId
    if (binding !== undefined) {
      try {
        const resumed = await server.request('thread/resume', {
          threadId: binding.threadId,
          cwd,
          model,
          approvalPolicy: askForApproval,
          sandbox: sandboxMode,
        }, { signal, timeoutMs: this.config.requestTimeoutMs })
        const threadId = typeof resumed?.thread?.id === 'string' && resumed.thread.id.length > 0
          ? resumed.thread.id
          : binding.threadId
        const rolloutPath = stripLongPathPrefix(resumed?.thread?.path) ?? binding.rolloutPath
        if (rolloutPath !== undefined) this.rolloutPaths.set(threadId, rolloutPath)
        this.logger?.debug?.(`[codex-app] resumed thread ${threadId} (${resumed?.thread?.turns?.length ?? 0} turns)`)
        return { threadId, rolloutPath, lastTurnId }
      } catch (error) {
        if (signal?.aborted) throw error
        this.logger?.warn?.(`[codex-app] thread/resume failed for ${binding.threadId}: ${errorMessage(error)}; starting a new thread`)
      }
    }
    const started = await server.request('thread/start', {
      cwd,
      model,
      approvalPolicy: askForApproval,
      sandbox: sandboxMode,
    }, { signal, timeoutMs: this.config.requestTimeoutMs })
    const threadId = started?.thread?.id
    if (typeof threadId !== 'string' || threadId.length === 0) {
      throw new CodexLlmError('codex app-server returned no thread id', CODES.CODEX_PROTOCOL)
    }
    const rolloutPath = stripLongPathPrefix(started?.thread?.path)
    if (rolloutPath !== undefined) this.rolloutPaths.set(threadId, rolloutPath)
    this.logger?.debug?.(`[codex-app] started thread ${threadId} (${rolloutPath ?? 'no rollout path'})`)
    lastTurnId = undefined
    return { threadId, rolloutPath, lastTurnId }
  }

  /**
   * Drive one Codex turn and project its notifications onto DSH chunks.
   * @returns {AsyncGenerator<any>} chunk stream.
   */
  async * runTurn(server, context) {
    const { threadId, cwd, model, sandbox, askForApproval, input, session, signal, reasoningEffort } = context
    const channel = createThreadChannel(server, threadId)
    /** @type {Map<string, { index: number, type: 'text' | 'reasoning', text: string, itemId: string }>} */
    const openBlocks = new Map()
    let nextIndex = 0
    let activityIndex = 1000
    let turnId
    let usage
    let terminal
    let aborted = false
    /** @type {Map<string, string>} itemId → phase of an agent message */
    const agentMessagePhases = new Map()
    /** @type {Set<string>} itemIds that produced at least one delta */
    const streamedItems = new Set()

    try {
      let startResponse
      try {
        startResponse = await server.request('turn/start', {
          threadId,
          input: [{ type: 'text', text: input, text_elements: [] }],
          cwd,
          model,
          approvalPolicy: askForApproval,
          sandboxPolicy: sandbox,
          ...reasoningEffort === undefined ? {} : { effort: reasoningEffort },
        }, { signal, timeoutMs: this.config.requestTimeoutMs })
      } catch (error) {
        if (signal?.aborted) throw new CodexLlmError('codex turn aborted before start', CODES.ABORTED, { cause: error })
        throw new CodexLlmError(`codex turn/start failed: ${errorMessage(error)}`, CODES.TRANSPORT, { cause: error })
      }
      if (typeof startResponse?.turn?.id === 'string') turnId = startResponse.turn.id
      this.sessionLog.append(session, TURN_RECORD_TYPE, {
        threadId,
        turnId: turnId ?? 'unknown',
        phase: 'started',
        status: 'inProgress',
        model,
        ...reasoningEffort === undefined ? {} : { effort: String(reasoningEffort) },
      })

      while (true) {
        const next = await withAbort(channel.next(), signal)
        if (next?.kind === 'abort') { aborted = true; break }
        if (next?.kind === 'closed') {
          throw new CodexLlmError(
            `codex app-server closed during the turn: ${errorMessage(next.error)}`,
            CODES.STREAM_CLOSED,
            { cause: next.error },
          )
        }
        const params = next.params ?? {}
        if (params.threadId !== undefined && params.threadId !== threadId) continue
        const notificationTurnId = typeof params.turnId === 'string' ? params.turnId : undefined
        if (turnId === undefined) {
          if (next.method === 'turn/started' && typeof params.turn?.id === 'string') turnId = params.turn.id
          else if (notificationTurnId !== undefined) turnId = notificationTurnId
        }
        if (notificationTurnId !== undefined && turnId !== undefined && notificationTurnId !== turnId) continue

        switch (next.method) {
          case 'item/started': {
            const item = params.item
            if (item?.type === 'agentMessage' && typeof item.id === 'string') {
              agentMessagePhases.set(item.id, typeof item.phase === 'string' ? item.phase : '')
            }
            this.recordItem(session, threadId, params.turnId ?? turnId, 'started', item)
            const activity = activityLine(item, 'started')
            if (activity) {
              const activityIdx = activityIndex++
              yield { type: 'block-start', index: activityIdx, blockType: 'text' }
              yield { type: 'text-delta', index: activityIdx, text: activity }
              yield { type: 'block-end', index: activityIdx, block: { type: 'text', text: activity } }
            }
            break
          }
          case 'item/agentMessage/delta': {
            const itemId = String(params.itemId ?? '')
            streamedItems.add(itemId)
            const phase = agentMessagePhases.get(itemId) ?? ''
            const block = ensureBlock(openBlocks, () => nextIndex++, itemId, phase === 'commentary' ? 'reasoning' : 'text')
            block.text += String(params.delta ?? '')
            yield block.type === 'text'
              ? { type: 'text-delta', index: block.index, text: String(params.delta ?? '') }
              : { type: 'reasoning-delta', index: block.index, text: String(params.delta ?? '') }
            break
          }
          case 'item/reasoning/textDelta':
          case 'item/reasoning/summaryTextDelta': {
            const itemId = String(params.itemId ?? 'reasoning')
            streamedItems.add(itemId)
            const block = ensureBlock(openBlocks, () => nextIndex++, itemId, 'reasoning')
            block.text += String(params.delta ?? '')
            yield { type: 'reasoning-delta', index: block.index, text: String(params.delta ?? '') }
            break
          }
          case 'item/completed': {
            const item = params.item
            if (item?.type === 'agentMessage' && typeof item.id === 'string') {
              if (!streamedItems.has(item.id) && typeof item.text === 'string' && item.text.length > 0) {
                const phase = typeof item.phase === 'string' ? item.phase : agentMessagePhases.get(item.id) ?? ''
                const block = ensureBlock(openBlocks, () => nextIndex++, item.id, phase === 'commentary' ? 'reasoning' : 'text')
                block.text += item.text
                yield block.type === 'text'
                  ? { type: 'text-delta', index: block.index, text: item.text }
                  : { type: 'reasoning-delta', index: block.index, text: item.text }
              }
              const block = openBlocks.get(item.id)
              if (block !== undefined) {
                yield { type: 'block-end', index: block.index, block: { type: block.type, text: block.text } }
                openBlocks.delete(item.id)
              }
            }
            this.recordItem(session, threadId, params.turnId ?? turnId, 'completed', item)
            const activity = activityLine(item, 'completed')
            if (activity) {
              const activityIdx = activityIndex++
              yield { type: 'block-start', index: activityIdx, blockType: 'text' }
              yield { type: 'text-delta', index: activityIdx, text: activity }
              yield { type: 'block-end', index: activityIdx, block: { type: 'text', text: activity } }
            }
            break
          }
          case 'thread/tokenUsage/updated': {
            const mapped = mapTokenUsage(params.tokenUsage)
            if (mapped.usage !== undefined) usage = mapped.usage
            if (mapped.contextWindow !== undefined) this.contextWindows.set(model, mapped.contextWindow)
            break
          }
          case 'turn/diff/updated': {
            this.sessionLog.append(session, ITEM_RECORD_TYPE, {
              threadId,
              turnId: params.turnId ?? turnId ?? 'unknown',
              itemId: `diff:${params.turnId ?? turnId ?? 'unknown'}`,
              phase: 'completed',
              kind: 'turnDiff',
              title: 'Cumulative file diff',
              detail: typeof params.diff === 'string' ? params.diff.slice(0, this.config.recordLimitBytes) : '',
            })
            break
          }
          case 'turn/plan/updated': {
            this.sessionLog.append(session, ITEM_RECORD_TYPE, {
              threadId,
              turnId: params.turnId ?? turnId ?? 'unknown',
              itemId: `plan:${params.turnId ?? turnId ?? 'unknown'}`,
              phase: 'completed',
              kind: 'plan',
              title: 'Execution plan',
              detail: safeJson(params.plan, this.config.recordLimitBytes),
            })
            break
          }
          case 'turn/completed': {
            terminal = params.turn
            break
          }
          default:
            break
        }
        if (terminal !== undefined) break
      }
    } finally {
      channel.close()
    }

    for (const block of openBlocks.values()) {
      yield { type: 'block-end', index: block.index, block: { type: block.type, text: block.text } }
    }
    openBlocks.clear()
    if (usage !== undefined) yield { type: 'usage', usage }

    if (aborted || signal?.aborted) {
      if (turnId !== undefined) {
        try {
          await server.request('turn/interrupt', { threadId, turnId }, { timeoutMs: 5000 })
        } catch (error) {
          this.logger?.debug?.(`[codex-app] turn/interrupt failed: ${errorMessage(error)}`)
        }
      }
      this.sessionLog.append(session, TURN_RECORD_TYPE, {
        threadId,
        turnId: turnId ?? 'unknown',
        phase: 'completed',
        status: 'interrupted',
        model,
      })
      yield {
        type: 'finish',
        reason: { kind: 'aborted', failure: { code: CODES.ABORTED, message: 'Codex turn interrupted by the caller' } },
        ...turnId === undefined ? {} : { replayState: { response: { turnId, status: 'interrupted' } } },
      }
      return
    }

    if (terminal === undefined) {
      throw new CodexLlmError('codex stream ended without turn/completed', CODES.CODEX_PROTOCOL)
    }
    const status = typeof terminal.status === 'string' ? terminal.status : 'failed'
    const errorText = terminal.error === null || terminal.error === undefined ? undefined : safeJson(terminal.error, 2048)
    this.sessionLog.append(session, TURN_RECORD_TYPE, {
      threadId,
      turnId: turnId ?? terminal.id ?? 'unknown',
      phase: 'completed',
      status,
      model,
      ...terminal.durationMs === null || terminal.durationMs === undefined ? {} : { durationMs: terminal.durationMs },
      ...errorText === undefined ? {} : { error: errorText },
    })

    if (status === 'completed') {
      yield {
        type: 'finish',
        reason: { kind: 'stop' },
        replayState: { response: { turnId: turnId ?? terminal.id, status } },
      }
      return
    }
    if (status === 'interrupted') {
      yield {
        type: 'finish',
        reason: { kind: 'aborted', failure: { code: CODES.ABORTED, message: 'Codex turn interrupted' } },
        replayState: { response: { turnId: turnId ?? terminal.id, status } },
      }
      return
    }
    yield {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: { code: CODES.CODEX_TURN_FAILED, message: errorText ?? `Codex turn ${status}` },
      },
      replayState: { response: { turnId: turnId ?? terminal.id, status } },
    }
  }

  /**
   * Record one non-message Codex activity item as a session plugin record.
   * @param {any} session live DSH session.
   * @param {string} threadId Codex thread id.
   * @param {string | undefined} turnId Codex turn id.
   * @param {'started' | 'completed'} phase item lifecycle phase.
   * @param {any} item raw `ThreadItem`.
   */
  recordItem(session, threadId, turnId, phase, item) {
    if (item === null || typeof item !== 'object') return
    const type = item.type
    if (type !== 'commandExecution' && type !== 'fileChange' && type !== 'mcpToolCall' && type !== 'plan' && type !== 'reasoning') return
    const detail = type === 'commandExecution'
      ? [typeof item.command === 'string' ? item.command : '', typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : ''].filter(Boolean).join('\n')
      : type === 'fileChange'
        ? safeJson(item.changes, this.config.recordLimitBytes)
        : type === 'reasoning'
          ? [...(item.summary ?? []), ...(item.content ?? [])].join('\n')
          : safeJson(item, this.config.recordLimitBytes)
    this.sessionLog.append(session, ITEM_RECORD_TYPE, {
      threadId,
      turnId: turnId ?? 'unknown',
      itemId: typeof item.id === 'string' ? item.id : `${type}:${phase}`,
      phase,
      kind: type,
      ...typeof item.status === 'string' ? { status: item.status } : {},
      title: itemTitle(type, item),
      detail: detail.slice(0, this.config.recordLimitBytes),
    })
  }

  // -------------------------------------------------------------- approvals

  /**
   * Answer one server-initiated request.
   *
   * Approval requests follow the session's DSH permission mode: `read-only`
   * declines every escalation, `never` never asks a human, and `ask` forwards
   * the question to DSH's approval seam and maps its outcome back.
   * @param {{ id: number | string, method: string, params: any }} request server request.
   * @param {object} context turn context.
   * @returns {Promise<unknown>} the response payload.
   */
  async handleServerRequest(request, context) {
    const { method, params } = request
    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
        return { decision: await this.decideApproval(method, params, context) }
      case 'item/permissions/requestApproval':
        return { permissions: { fileSystem: null, network: null } }
      case 'item/tool/requestUserInput':
        return { answers: {} }
      case 'mcpServer/elicitation/request':
        return { action: 'decline', content: null, _meta: null }
      case 'item/tool/call':
        return { success: false, contentItems: [] }
      case 'currentTime/read':
        return { currentTimeAt: Math.floor(Date.now() / 1000) }
      case 'account/chatgptAuthTokens/refresh':
      case 'attestation/generate':
        return { __rpcError: `dsh-codex-app-provider does not implement "${method}"`, code: -32601 }
      default:
        return { __rpcError: `dsh-codex-app-provider does not handle server request "${method}"`, code: -32601 }
    }
  }

  /**
   * Decide one approval request under the session's permission mode.
   * @param {string} method approval method name.
   * @param {any} params approval payload.
   * @param {object} context turn context.
   * @returns {Promise<'accept' | 'decline' | 'cancel'>} the Codex decision.
   */
  async decideApproval(method, params, context) {
    const { session, agent, approvalPolicy, threadId, signal } = context
    const sandboxMode = effectiveSandboxMode(this.describeSession(session), this.config.sandboxMode)
    const reason = typeof params?.reason === 'string' ? params.reason : undefined
    const toolName = method === 'item/fileChange/requestApproval' ? 'codex:fileChange' : 'codex:commandExecution'
    const base = {
      threadId,
      ...typeof params?.turnId === 'string' ? { turnId: params.turnId } : {},
      requestId: String(params?.itemId ?? params?.callId ?? ''),
      kind: method,
      summary: summarizeApproval(method, params, this.config.recordLimitBytes),
    }
    this.sessionLog.append(session, 'plugin:codex-app/approval', { ...base, phase: 'requested', summary: base.summary })

    if (sandboxMode === 'read-only') {
      this.sessionLog.append(session, 'plugin:codex-app/approval', { ...base, phase: 'resolved', decision: 'decline' })
      return 'decline'
    }
    if (approvalPolicy === 'never' || this.requestApproval === undefined || agent === undefined) {
      const decision = approvalPolicy === 'never' ? 'accept' : 'decline'
      this.sessionLog.append(session, 'plugin:codex-app/approval', { ...base, phase: 'resolved', decision })
      return decision
    }
    try {
      const outcome = await this.requestApproval({ agent, toolName, reason, signal })
      const decision = decisionFromOutcome(outcome)
      this.sessionLog.append(session, 'plugin:codex-app/approval', { ...base, phase: 'resolved', decision })
      return decision
    } catch (error) {
      this.logger?.warn?.(`[codex-app] approval routing failed: ${errorMessage(error)}`)
      this.sessionLog.append(session, 'plugin:codex-app/approval', { ...base, phase: 'resolved', decision: 'decline' })
      return 'decline'
    }
  }
}

/** Extract the model id from a raw catalog entry. */
function modelIdOf(entry) {
  if (entry === null || typeof entry !== 'object') return undefined
  if (typeof entry.id === 'string' && entry.id.length > 0) return entry.id
  if (typeof entry.model === 'string' && entry.model.length > 0) return entry.model
  return undefined
}

/** Normalize `supportedReasoningEfforts` into DSH effort descriptors. */
function reasoningEffortsOf(entry) {
  const raw = entry?.supportedReasoningEfforts
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const efforts = []
  for (const option of raw) {
    const id = typeof option === 'string'
      ? option
      : typeof option?.reasoningEffort === 'string'
        ? option.reasoningEffort
        : typeof option?.id === 'string' ? option.id : undefined
    if (id === undefined || id.length === 0 || seen.has(id)) continue
    seen.add(id)
    efforts.push({
      id,
      name: id,
      ...typeof option?.description === 'string' && option.description.length > 0 ? { description: option.description } : {},
    })
  }
  return efforts
}

/** Ensure one open text/reasoning block keyed by Codex item id. */
function ensureBlock(openBlocks, nextIndex, itemId, type) {
  let block = openBlocks.get(itemId)
  if (block === undefined) {
    block = { index: nextIndex(), type, text: '', itemId }
    openBlocks.set(itemId, block)
  }
  return block
}

/** Render a human-readable title for one Codex item kind. */
function itemTitle(type, item) {
  switch (type) {
    case 'commandExecution': return typeof item.command === 'string' ? item.command.slice(0, 160) : 'Command execution'
    case 'fileChange': return 'File change'
    case 'mcpToolCall': return typeof item.name === 'string' ? `MCP ${item.name}` : 'MCP tool call'
    case 'plan': return 'Plan'
    case 'reasoning': return 'Reasoning'
    default: return type
  }
}

/** Compact one approval payload for the durable record. */
function summarizeApproval(method, params, limit) {
  if (method === 'item/commandExecution/requestApproval') {
    const command = typeof params?.command === 'string' ? params.command : undefined
    return command ?? safeJson(params, limit)
  }
  if (method === 'item/fileChange/requestApproval') {
    const paths = params?.fileChanges !== null && typeof params?.fileChanges === 'object'
      ? Object.keys(params.fileChanges)
      : []
    return paths.length > 0 ? paths.join(', ') : safeJson(params, limit)
  }
  return safeJson(params, limit)
}

/** Serialize to bounded JSON without throwing on cycles. */
function safeJson(value, limit) {
  try {
    const text = JSON.stringify(value)
    return typeof text === 'string' ? text.slice(0, limit) : ''
  } catch {
    return ''
  }
}

/** Render an error's message without letting hostile coercion escape. */
function errorMessage(error) {
  if (error === undefined || error === null) return 'unknown error'
  try {
    return error instanceof Error ? error.message : String(error)
  } catch {
    return 'unrenderable error'
  }
}

/** Compact one-line description of a request's message projection, for diagnostics. */
function describeMessages(messages) {
  return messages.map((message, index) => {
    const source = message.source ?? {}
    const text = (message.content ?? [])
      .filter(block => block?.type === 'text')
      .map(block => block.text)
      .join(' ')
      .replace(/\s+/gu, ' ')
      .slice(0, 60)
    return `${index}:${message.role}/${source.kind ?? '-'}${source.form === undefined ? '' : `/${source.form}`}="${text}"`
  }).join(' | ')
}
/** Human-readable activity line for Codex tool items, without faking DSH tool calls. */
function activityLine(item, phase) {
  if (item === undefined || item === null) return ''
  const clip = (value, limit = 180) => typeof value === 'string' ? value.replace(/\s+/gu, ' ').slice(0, limit) : ''
  switch (item.type) {
    case 'commandExecution': {
      if (phase === 'started') return `\n▸ $ ${clip(item.command, 240)}\n`
      const failed = item.status === 'failed' || (typeof item.exitCode === 'number' && item.exitCode !== 0)
      const output = clip(item.aggregatedOutput, 700)
      return `\n${failed ? '✗' : '✓'} 命令${failed ? '失败' : '完成'}${output ? `\n\`\`\`\n${output}\n\`\`\`\n` : '\n'}`
    }
    case 'fileChange': {
      const paths = Array.isArray(item.changes) ? item.changes.map(change => change?.path).filter(Boolean) : []
      const label = paths.length > 0 ? paths.join(', ') : clip(item.title, 120)
      return phase === 'started' ? `\n▸ 修改文件 ${label}\n` : `\n✓ 文件已更新 ${label}\n`
    }
    case 'mcpToolCall':
      return phase === 'started' ? `\n▸ 工具 ${clip(item.tool ?? item.title ?? item.name, 120)}\n` : '\n✓ 工具完成\n'
    default:
      return ''
  }
}
