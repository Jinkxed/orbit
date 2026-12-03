/** What Electron puts before an error thrown in a main-process ipc handler when it reaches the renderer. */
const REMOTE_PREFIX = /^Error invoking remote method '[^']+': (Error: )?/

/**
 * An error's message for display, without Electron's remote-method prefix; `fallback` (else the value as text)
 * for anything that is not an Error.
 */
export function errorMessage(err: unknown, fallback?: string): string {
  if (err instanceof Error) return err.message.replace(REMOTE_PREFIX, '')
  return fallback ?? String(err)
}
