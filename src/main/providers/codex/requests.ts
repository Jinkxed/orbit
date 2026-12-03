/**
 * The app-server requests that need Chad, and how one is told apart from another across connections. Electron-free:
 * the Codex watcher in the keeper process imports this.
 */

/** Approval requests: a command, a file change, a permission. */
export const APPROVAL_METHODS: ReadonlySet<string> = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
])

/** The question request (item/tool/requestUserInput). */
export const QUESTION_METHOD = 'item/tool/requestUserInput'

/** Every request that needs Chad: approvals and questions. */
export const ASK_METHODS: ReadonlySet<string> = new Set([...APPROVAL_METHODS, QUESTION_METHOD])

/**
 * A request's identity by thread and item (and approval, when one item asks more than once), not by its JSON-RPC id:
 * the server sends a pending request again to every connection that resumes the thread, under a new id.
 */
export function requestKey(params: Record<string, unknown>): string {
  const approval = typeof params['approvalId'] === 'string' ? `:${params['approvalId']}` : ''
  return `${String(params['threadId'])}:${String(params['itemId'])}${approval}`
}
