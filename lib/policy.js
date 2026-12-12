/**
 * DSH permission mode → Codex app-server vocabulary.
 *
 * DSH keeps two independent controls per session:
 *   - sandbox mode (`read-only` / `workspace-write` / `danger-full-access`),
 *   - approval policy (`ask` / `never`).
 *
 * Codex has the same two axes (`SandboxPolicy` objects and `AskForApproval`),
 * so the mapping is a direct projection. Unknown or missing values fall back
 * to the conservative Codex defaults (`workspace-write` + `on-request`) rather
 * than to full access.
 *
 * The session is described by a plain, host-free descriptor so this module can
 * be unit-tested without a Cordis context:
 *
 * ```js
 * { events?: readonly SessionEvent[], sandboxMode?: string, approvalPolicy?: string }
 * ```
 *
 * @module dsh-codex-app-provider/policy
 */

/** Every DSH sandbox mode, weakest first. */
export const SANDBOX_MODES = Object.freeze(['read-only', 'workspace-write', 'danger-full-access'])

/** Every DSH approval policy. */
export const APPROVAL_POLICIES = Object.freeze(['ask', 'never'])

/**
 * Find the newest `eventType` event's payload field in a session log.
 * @param {readonly any[]} events committed session events, oldest first.
 * @param {string} eventType event type to match.
 * @param {string} field payload field to read.
 * @returns {unknown} the newest value, or undefined when no such event exists.
 */
export function lastEventField(events, eventType, field) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== eventType) continue
    const data = event.data
    if (data !== null && typeof data === 'object') return data[field]
  }
  return undefined
}

/**
 * Resolve the effective DSH sandbox mode for one session.
 * @param {{ events?: readonly any[], sandboxMode?: string } | undefined} session host-provided session descriptor.
 * @param {string} configured deployment-level override (`inherit` keeps the session value).
 * @returns {'read-only' | 'workspace-write' | 'danger-full-access'} the effective mode.
 */
export function effectiveSandboxMode(session, configured) {
  if (configured !== undefined && configured !== 'inherit') return configured
  const resolved = session?.sandboxMode
  if (typeof resolved === 'string' && SANDBOX_MODES.includes(resolved)) return resolved
  const logged = lastEventField(session?.events ?? [], 'sandbox/mode', 'mode')
  if (typeof logged === 'string' && SANDBOX_MODES.includes(logged)) return logged
  return 'workspace-write'
}

/**
 * Resolve the effective DSH approval policy for one session.
 * @param {{ events?: readonly any[], approvalPolicy?: string } | undefined} session host-provided session descriptor.
 * @param {string} configured deployment-level override (`inherit` keeps the session value).
 * @returns {'ask' | 'never'} the effective policy.
 */
export function effectiveApprovalPolicy(session, configured) {
  if (configured !== undefined && configured !== 'inherit') return configured
  const resolved = session?.approvalPolicy
  if (typeof resolved === 'string' && APPROVAL_POLICIES.includes(resolved)) return resolved
  const logged = lastEventField(session?.events ?? [], 'approval/policy', 'policy')
  if (typeof logged === 'string' && APPROVAL_POLICIES.includes(logged)) return logged
  return 'ask'
}

/**
 * Build the Codex `SandboxPolicy` object for a DSH mode.
 * @param {'read-only' | 'workspace-write' | 'danger-full-access'} mode DSH sandbox mode.
 * @param {string} cwd absolute session workspace root.
 * @returns {Record<string, unknown>} a `SandboxPolicy` accepted by `turn/start`.
 */
export function sandboxPolicyFor(mode, cwd) {
  switch (mode) {
    case 'read-only':
      return { type: 'readOnly', networkAccess: false }
    case 'danger-full-access':
      return { type: 'dangerFullAccess' }
    case 'workspace-write':
    default:
      return {
        type: 'workspaceWrite',
        writableRoots: [cwd],
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      }
  }
}

/**
 * Map a DSH approval policy onto Codex's `AskForApproval`.
 * @param {'ask' | 'never'} policy DSH policy.
 * @returns {'on-request' | 'never'} the Codex policy.
 */
export function askForApprovalFor(policy) {
  return policy === 'never' ? 'never' : 'on-request'
}

/**
 * Map one DSH approval outcome onto a Codex approval decision.
 * @param {'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'} outcome DSH outcome.
 * @returns {'accept' | 'decline' | 'cancel'} the Codex decision.
 */
export function decisionFromOutcome(outcome) {
  switch (outcome) {
    case 'allowed-once': return 'accept'
    case 'cancelled': return 'cancel'
    default: return 'decline'
  }
}
