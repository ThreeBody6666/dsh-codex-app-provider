/**
 * Lazy, single-instance owner of the shared `codex app-server` process.
 *
 * The process is spawned on the first request and reused for every thread and
 * session. When it exits (crash, manual kill, OOM) the supervisor forgets it
 * and the next request starts a fresh one; existing thread ids survive because
 * Codex persists each thread's rollout under `$CODEX_HOME/sessions`.
 *
 * @module dsh-codex-app-provider/supervisor
 */

import { CodexTransportError } from './app-server.js'

/** Manages one shared app-server child. */
export class CodexSupervisor {
  /** @type {import('./app-server.js').CodexAppServer | undefined} */
  #server
  /** @type {Promise<import('./app-server.js').CodexAppServer> | undefined} */
  #starting
  #disposed = false
  #spawnCount = 0

  /**
   * @param {object} options supervisor options.
   * @param {() => import('./app-server.js').CodexAppServer} options.create builds an unstarted server.
   * @param {object} [options.logger] optional logger.
   */
  constructor(options) {
    this.create = options.create
    this.logger = options.logger
  }

  /** Number of child processes started so far, for diagnostics and tests. */
  get spawnCount() {
    return this.#spawnCount
  }

  /** Whether a live child is currently held. */
  get connected() {
    return this.#server !== undefined && this.#server.alive
  }

  /**
   * Return the initialized shared server, starting it when needed.
   * @param {AbortSignal} [signal] cancellation for the startup handshake.
   * @returns {Promise<import('./app-server.js').CodexAppServer>} the live server.
   */
  async acquire(signal) {
    if (this.#disposed) throw new CodexTransportError('codex app-server supervisor is disposed')
    if (this.#server !== undefined && this.#server.alive) return this.#server
    if (this.#starting !== undefined) return this.#starting
    const starting = this.#start(signal)
    this.#starting = starting
    try {
      return await starting
    } finally {
      if (this.#starting === starting) this.#starting = undefined
    }
  }

  /**
   * Start one child and wire its lifecycle back into this supervisor.
   * @param {AbortSignal} [signal] cancellation for the startup handshake.
   * @returns {Promise<import('./app-server.js').CodexAppServer>} the initialized server.
   */
  async #start(signal) {
    const server = this.create()
    this.#spawnCount += 1
    this.logger?.debug?.(`[codex-app] starting codex app-server (spawn #${this.#spawnCount})`)
    const offClose = server.onClose((error) => {
      if (this.#server === server) this.#server = undefined
      this.logger?.debug?.(`[codex-app] codex app-server closed: ${error?.message ?? 'no reason'}`)
    })
    try {
      const info = await server.start({ signal })
      this.logger?.debug?.(`[codex-app] codex app-server ready: ${info?.userAgent ?? 'unknown'} (codexHome=${info?.codexHome ?? 'unknown'})`)
      this.#server = server
      return server
    } catch (error) {
      offClose()
      await server.close(500).catch(() => {})
      throw error
    }
  }

  /**
   * Stop the shared child and refuse further acquisitions.
   * @returns {Promise<void>} resolves once the child is gone.
   */
  async dispose() {
    this.#disposed = true
    const server = this.#server
    this.#server = undefined
    if (server !== undefined) await server.close().catch(() => {})
  }
}
