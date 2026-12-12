/**
 * Newline-delimited JSON-RPC 2.0 client for `codex app-server`.
 *
 * One connection serves many threads: responses are dispatched by `id`,
 * notifications by `method` (fanned out to every listener, filtered by the
 * caller), and server-initiated requests are answered through a registered
 * handler. A process exit rejects every in-flight request with a transport
 * error and notifies close listeners so the supervisor can respawn.
 *
 * @module dsh-codex-app-provider/app-server
 */

import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

/** A structured JSON-RPC error returned by the server. */
export class CodexRpcError extends Error {
  /**
   * @param {string} message human-readable failure.
   * @param {number | string | undefined} code JSON-RPC error code, when present.
   * @param {unknown} data attached error payload.
   */
  constructor(message, code, data) {
    super(message)
    this.name = 'CodexRpcError'
    this.code = code
    this.data = data
  }
}

/** The transport died: process exit, broken pipe, or explicit close. */
export class CodexTransportError extends Error {
  /**
   * @param {string} message human-readable failure.
   * @param {ErrorOptions} [options] optional cause.
   */
  constructor(message, options) {
    super(message, options)
    this.name = 'CodexTransportError'
  }
}

/** One live app-server child process. */
export class CodexAppServer {
  /** @type {import('node:child_process').ChildProcess | undefined} */
  #child
  /** @type {import('node:readline').Interface | undefined} */
  #lines
  /** @type {Map<number, { resolve: (value: unknown) => void, reject: (error: Error) => void, timer: NodeJS.Timeout | undefined, detach: (() => void) | undefined }>} */
  #pending = new Map()
  #nextId = 1
  /** @type {Set<(notification: { method: string, params: unknown }) => void>} */
  #notificationListeners = new Set()
  /** @type {Set<(request: { id: number | string, method: string, params: unknown }) => void>} */
  #serverRequestListeners = new Set()
  /** @type {Set<(error: Error | undefined) => void>} */
  #closeListeners = new Set()
  #closedReason
  #stderrTail = ''
  #started = false

  /**
   * @param {object} options connection options.
   * @param {string} options.command executable to spawn.
   * @param {string[]} [options.prefixArgs] arguments placed before `app-server`.
   * @param {boolean} [options.shell] whether the platform shell must interpret `command`.
   * @param {string} [options.cwd] child working directory.
   * @param {Record<string, string | undefined>} [options.env] child environment.
   * @param {object} [options.logger] optional logger with `debug`/`warn`/`error`.
   * @param {number} [options.startupTimeoutMs] bounded `initialize` handshake.
   * @param {number} [options.requestTimeoutMs] default per-request timeout.
   */
  constructor(options) {
    this.command = options.command
    this.prefixArgs = options.prefixArgs ?? []
    this.shell = options.shell === true
    this.cwd = options.cwd
    this.env = options.env ?? process.env
    this.logger = options.logger
    this.startupTimeoutMs = options.startupTimeoutMs ?? 20_000
    this.requestTimeoutMs = options.requestTimeoutMs ?? 120_000
    this.userAgentInfo = { name: 'dsh-codex-app-provider', version: '0.1.0' }
  }

  /** Whether the child is still running. */
  get alive() {
    return this.#child !== undefined && this.#closedReason === undefined
  }

  /** OS process id of the child, when it is running. */
  get pid() {
    return this.#child?.pid
  }

  /** Human-readable reason the connection closed, when it did. */
  get closeReason() {
    return this.#closedReason
  }

  /**
   * Spawn the child and complete the `initialize` handshake.
   * @param {{ signal?: AbortSignal }} [options] cancellation for the handshake.
   * @returns {Promise<{ userAgent?: string, codexHome?: string, platformFamily?: string, platformOs?: string }>}
   */
  async start(options = {}) {
    if (this.#child !== undefined) return this.#initializeResult
    const child = spawn(this.command, [...this.prefixArgs, 'app-server'], {
      cwd: this.cwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: this.shell,
      windowsHide: true,
    })
    this.#child = child
    child.on('error', (error) => {
      this.#fail(new CodexTransportError(`codex app-server failed to start: ${error.message}`, { cause: error }))
    })
    child.on('exit', (code, signal) => {
      const detail = signal !== null ? `signal ${signal}` : `exit code ${String(code)}`
      this.#fail(new CodexTransportError(`codex app-server exited (${detail})${this.#stderrSuffix()}`))
    })
    if (child.stdout !== null) {
      this.#lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
      this.#lines.on('line', line => this.#onLine(line))
    }
    if (child.stderr !== null) {
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk) => {
        this.#stderrTail = (this.#stderrTail + chunk).slice(-4000)
        this.logger?.debug?.(`[codex-app] app-server stderr: ${String(chunk).trimEnd()}`)
      })
    }
    this.#started = true
    this.#initializeResult = await this.request('initialize', {
      clientInfo: this.userAgentInfo,
      capabilities: {},
    }, { signal: options.signal, timeoutMs: this.startupTimeoutMs })
    return this.#initializeResult
  }

  /** @type {Record<string, unknown> | undefined} */
  #initializeResult

  /** Trailing stderr text used to enrich a transport failure. */
  #stderrSuffix() {
    const tail = this.#stderrTail.trim()
    return tail.length === 0 ? '' : `: ${tail.split(/\r?\n/u).slice(-3).join(' | ')}`
  }

  /**
   * Send one request and await its result.
   * @param {string} method JSON-RPC method.
   * @param {unknown} params request params.
   * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options] cancellation and timeout.
   * @returns {Promise<any>} the `result` member.
   */
  request(method, params, options = {}) {
    const child = this.#child
    if (child === undefined || child.stdin === null || this.#closedReason !== undefined) {
      return Promise.reject(new CodexTransportError(this.#closedReason ?? 'codex app-server is not running'))
    }
    const id = this.#nextId++
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs
    return new Promise((resolve, reject) => {
      let detach
      const timer = timeoutMs > 0
        ? setTimeout(() => {
          this.#pending.delete(id)
          detach?.()
          reject(new CodexRpcError(`codex app-server request "${method}" timed out after ${timeoutMs}ms`, 'TIMEOUT', undefined))
        }, timeoutMs)
        : undefined
      if (options.signal !== undefined) {
        const onAbort = () => {
          this.#pending.delete(id)
          clearTimeout(timer)
          reject(new CodexTransportError(`codex app-server request "${method}" aborted`))
        }
        if (options.signal.aborted) {
          clearTimeout(timer)
          reject(new CodexTransportError(`codex app-server request "${method}" aborted`))
          return
        }
        options.signal.addEventListener('abort', onAbort, { once: true })
        detach = () => options.signal.removeEventListener('abort', onAbort)
      }
      this.#pending.set(id, { resolve, reject, timer, detach })
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      } catch (error) {
        this.#pending.delete(id)
        clearTimeout(timer)
        detach?.()
        reject(new CodexTransportError(`codex app-server write failed: ${String(error)}`, { cause: error }))
      }
    })
  }

  /**
   * Send one notification (no response expected).
   * @param {string} method JSON-RPC method.
   * @param {unknown} params notification params.
   * @returns {boolean} whether the write was accepted.
   */
  notify(method, params) {
    const child = this.#child
    if (child === undefined || child.stdin === null || this.#closedReason !== undefined) return false
    try {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
      return true
    } catch {
      return false
    }
  }

  /**
   * Answer one server-initiated request.
   * @param {number | string} id the request id.
   * @param {unknown} result response payload.
   */
  respond(id, result) {
    const child = this.#child
    if (child === undefined || child.stdin === null) return
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
  }

  /**
   * Answer one server-initiated request with a JSON-RPC error.
   * @param {number | string} id the request id.
   * @param {number} code JSON-RPC error code.
   * @param {string} message human-readable failure.
   */
  respondError(id, code, message) {
    const child = this.#child
    if (child === undefined || child.stdin === null) return
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`)
  }

  /**
   * Observe every notification.
   * @param {(notification: { method: string, params: any }) => void} listener notification handler.
   * @returns {() => void} unsubscribe.
   */
  onNotification(listener) {
    this.#notificationListeners.add(listener)
    return () => this.#notificationListeners.delete(listener)
  }

  /**
   * Handle server-initiated requests.
   * @param {(request: { id: number | string, method: string, params: any }) => Promise<unknown> | unknown} handler request handler.
   * @returns {() => void} unsubscribe.
   */
  onServerRequest(handler) {
    this.#serverRequestListeners.add(handler)
    return () => this.#serverRequestListeners.delete(handler)
  }

  /**
   * Observe connection termination.
   * @param {(error: Error | undefined) => void} listener close handler.
   * @returns {() => void} unsubscribe.
   */
  onClose(listener) {
    this.#closeListeners.add(listener)
    return () => this.#closeListeners.delete(listener)
  }

  /**
   * Terminate the child, escalating to a hard kill after `graceMs`.
   * @param {number} [graceMs] grace period before SIGKILL.
   * @returns {Promise<void>} resolves once the process is gone or the grace elapsed.
   */
  async close(graceMs = 3000) {
    const child = this.#child
    this.#fail(new CodexTransportError('codex app-server closed by the host'))
    if (child === undefined || child.exitCode !== null || child.signalCode !== null) return
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* already gone */ }
        resolve()
      }, graceMs)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
      try { child.kill('SIGTERM') } catch { /* already gone */ }
    })
  }

  /**
   * Route one stdout line to a response, a server request, or a notification.
   * @param {string} line one complete JSON line.
   */
  #onLine(line) {
    const trimmed = line.trim()
    if (trimmed.length === 0) return
    let message
    try {
      message = JSON.parse(trimmed)
    } catch {
      this.logger?.warn?.(`[codex-app] ignoring non-JSON stdout line: ${trimmed.slice(0, 200)}`)
      return
    }
    if (message === null || typeof message !== 'object') return
    if (typeof message.method === 'string') {
      if (message.id !== undefined) {
        void this.#handleServerRequest(message.id, message.method, message.params)
      } else {
        for (const listener of this.#notificationListeners) {
          try { listener({ method: message.method, params: message.params }) } catch (error) {
            this.logger?.warn?.(`[codex-app] notification listener failed: ${String(error)}`)
          }
        }
      }
      return
    }
    if (message.id === undefined) return
    const pending = this.#pending.get(message.id)
    if (pending === undefined) return
    this.#pending.delete(message.id)
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    pending.detach?.()
    if (message.error !== undefined && message.error !== null) {
      const error = new CodexRpcError(
        typeof message.error.message === 'string' ? message.error.message : 'codex app-server request failed',
        message.error.code,
        message.error.data,
      )
      pending.reject(error)
    } else {
      pending.resolve(message.result)
    }
  }

  /**
   * Dispatch one server-initiated request to the registered handler.
   * @param {number | string} id request id.
   * @param {string} method request method.
   * @param {unknown} params request payload.
   */
  async #handleServerRequest(id, method, params) {
    for (const listener of this.#serverRequestListeners) {
      try {
        const result = await listener({ id, method, params })
        if (result === undefined) continue
        if (result !== null && typeof result === 'object' && typeof result.__rpcError === 'string') {
          this.respondError(id, result.code ?? -32603, result.__rpcError)
          return
        }
        this.respond(id, result)
        return
      } catch (error) {
        this.respondError(id, -32603, error instanceof Error ? error.message : String(error))
        return
      }
    }
    this.respondError(id, -32601, `no handler for server request "${method}"`)
  }

  /**
   * Reject every in-flight request and publish the close event exactly once.
   * @param {Error} reason failure that describes the termination.
   */
  #fail(reason) {
    if (this.#closedReason !== undefined) return
    this.#closedReason = reason
    for (const [id, pending] of this.#pending) {
      this.#pending.delete(id)
      if (pending.timer !== undefined) clearTimeout(pending.timer)
      pending.detach?.()
      pending.reject(reason)
    }
    for (const listener of this.#closeListeners) {
      try { listener(reason) } catch { /* contained */ }
    }
  }
}
