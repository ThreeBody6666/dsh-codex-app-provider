/**
 * Durable DSH-session → Codex-thread binding, plus the small append helper the
 * adapter uses for its activity records.
 *
 * The binding is written as one *plugin record* in the DSH session log
 * (`plugin:codex-app/thread`). Plugin records are committed with
 * `ignorable: true`, which is exactly the envelope contract the persistence
 * reader uses to retain and skip an event type the mounted build does not
 * know. The record therefore survives restart and fork, and is never part of
 * the model-visible surface.
 *
 * Only the mapping is stored here — `threadId`, the workspace it was created
 * in, the model it was created for, and the last completed turn id. The
 * conversation itself lives exclusively in Codex's own rollout file under
 * `$CODEX_HOME/sessions`.
 *
 * @module dsh-codex-app-provider/binding
 */

/** Plugin record type that carries the thread mapping. */
export const THREAD_RECORD_TYPE = 'plugin:codex-app/thread'
/** Plugin record type for one Codex turn lifecycle. */
export const TURN_RECORD_TYPE = 'plugin:codex-app/turn'
/** Plugin record type for one Codex activity item (tool call, file change, plan, diff). */
export const ITEM_RECORD_TYPE = 'plugin:codex-app/item'
/** Plugin record type for one Codex approval interaction. */
export const APPROVAL_RECORD_TYPE = 'plugin:codex-app/approval'

/** Current binding payload version. */
export const THREAD_RECORD_VERSION = 1

/**
 * Validate a stored binding payload before use.
 * @param {unknown} value raw record payload.
 * @returns {{ threadId: string, sessionId: string, cwd: string, model: string, rolloutPath: string | undefined, lastTurnId: string | undefined, createdAt: number } | undefined} the validated binding.
 */
export function normalizeBinding(value) {
  if (value === null || typeof value !== 'object') return undefined
  const record = /** @type {Record<string, unknown>} */ (value)
  if (record.version !== THREAD_RECORD_VERSION) return undefined
  if (typeof record.threadId !== 'string' || record.threadId.length === 0) return undefined
  if (typeof record.sessionId !== 'string' || record.sessionId.length === 0) return undefined
  return {
    threadId: record.threadId,
    sessionId: record.sessionId,
    cwd: typeof record.cwd === 'string' ? record.cwd : '',
    model: typeof record.model === 'string' ? record.model : '',
    rolloutPath: typeof record.rolloutPath === 'string' && record.rolloutPath.length > 0 ? record.rolloutPath : undefined,
    lastTurnId: typeof record.lastTurnId === 'string' && record.lastTurnId.length > 0 ? record.lastTurnId : undefined,
    createdAt: typeof record.createdAt === 'number' ? record.createdAt : 0,
  }
}

/**
 * Build the session-log adapter over the host's plugin-record primitives.
 *
 * Both primitives are injected so this module stays free of host imports and
 * can be unit-tested with an in-memory log.
 * @param {object} options store options.
 * @param {(session: any, type: string, data: any) => unknown} options.appendRecord host `appendPluginRecord`.
 * @param {(event: any) => { type: string, data: unknown } | undefined} options.readRecord host `pluginRecordOf`.
 * @param {object} [options.logger] optional logger for contained append failures.
 * @returns {{
 *   append: (session: any, type: string, data: Record<string, unknown>) => void,
 *   records: (session: any, type: string) => any[],
 *   readThread: (session: any) => ReturnType<typeof normalizeBinding>,
 *   writeThread: (session: any, binding: Record<string, unknown>) => void,
 * }} the session-log adapter.
 */
export function createSessionLog(options) {
  const { appendRecord, readRecord } = options
  const logger = options.logger

  /** Walk one session log newest-first, calling `visit` for each plugin record. */
  const scan = (session, visit) => {
    if (session === undefined || session === null) return
    let events
    try {
      events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
    } catch {
      return
    }
    for (let index = events.length - 1; index >= 0; index -= 1) {
      let record
      try {
        record = readRecord(events[index])
      } catch {
        continue
      }
      if (record === undefined) continue
      if (visit(record) === true) return
    }
  }

  return {
    /**
     * Append one plugin record, containing any failure: activity records are
     * diagnostics and must never fail the model call that produced them.
     * @param {any} session live DSH session.
     * @param {string} type plugin record type.
     * @param {Record<string, unknown>} data JSON payload.
     * @returns {void}
     */
    append(session, type, data) {
      if (session === undefined || session === null) return
      try {
        appendRecord(session, type, data)
      } catch (error) {
        logger?.warn?.(`[codex-app] failed to append ${type}: ${String(error)}`)
      }
    },
    /**
     * Read every committed record of one type, oldest first.
     * @param {any} session live DSH session.
     * @param {string} type plugin record type.
     * @returns {any[]} record payloads.
     */
    records(session, type) {
      const found = []
      scan(session, (record) => {
        if (record.type === type) found.push(record.data)
      })
      return found.reverse()
    },
    /**
     * Read the newest committed thread binding from one session log.
     * @param {any} session live DSH session.
     * @returns {ReturnType<typeof normalizeBinding>} the newest valid binding.
     */
    readThread(session) {
      let binding
      scan(session, (record) => {
        if (record.type !== THREAD_RECORD_TYPE) return false
        binding = normalizeBinding(record.data)
        return binding !== undefined
      })
      return binding
    },
    /**
     * Append one new binding record. Later records supersede earlier ones.
     * @param {any} session live DSH session.
     * @param {Record<string, unknown>} binding payload to commit.
     * @returns {void}
     */
    writeThread(session, binding) {
      this.append(session, THREAD_RECORD_TYPE, { version: THREAD_RECORD_VERSION, ...binding })
    },
  }
}

/**
 * Strip the Windows long-path prefix that `thread/resume` may add.
 * @param {string | undefined} path rollout path as reported by app-server.
 * @returns {string | undefined} a path usable with `fs`.
 */
export function stripLongPathPrefix(path) {
  if (typeof path !== 'string') return undefined
  return path.startsWith('\\\\?\\') ? path.slice(4) : path
}
