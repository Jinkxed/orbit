import { isRecord, trimmedText } from '../../../shared/guards'
import type { ConnectorHint } from '../types'

/** Project the installed app inventory to labels and availability, or undefined for a malformed response. */
export function connectorHints(snapshot: unknown): readonly ConnectorHint[] | undefined {
  if (!isRecord(snapshot) || !Array.isArray(snapshot.apps)) return

  const hints: ConnectorHint[] = []
  const apps: unknown[] = snapshot.apps
  for (const app of apps) {
    if (!isRecord(app)) return
    const { id, runtimeName, enabled, callable } = app
    if (typeof id !== 'string' || (runtimeName !== null && typeof runtimeName !== 'string') ||
        typeof enabled !== 'boolean' || typeof callable !== 'boolean') return
    const name = trimmedText(runtimeName)
    if (name && name !== id) hints.push({ name, enabled, callable: enabled && callable })
  }
  return hints
}
