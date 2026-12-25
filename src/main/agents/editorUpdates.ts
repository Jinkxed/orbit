import type { DatabaseSync } from 'node:sqlite'
import type { ChangeEvent } from '../../shared/types'
import { stmt } from '../store/db'

export type ManagedEditorScope = {
  runId: string
  keys: ReadonlySet<string>
  runs?: ReadonlySet<string>
  outside?: ReadonlySet<string>
}

type Watch = {
  agentId: string
  caller?: string
  scope?: ManagedEditorScope
  notify(): void
}

/** Walk up from named records so newly attached descendants can wake an editor. */
function changedAncestors(db: DatabaseSync, runs: string[], outside: string[]) {
  return new Set(stmt(db, `WITH RECURSIVE ancestors(provider, ref) AS (
    SELECT substr(parent_ref,1,instr(parent_ref,':')-1), substr(parent_ref,instr(parent_ref,':')+1)
    FROM runs WHERE id IN (SELECT value FROM json_each(?)) AND instr(parent_ref,':') > 0
    UNION
    SELECT provider,native_ref FROM external_sessions WHERE id IN (SELECT value FROM json_each(?))
    UNION
    SELECT substr(r.parent_ref,1,instr(r.parent_ref,':')-1), substr(r.parent_ref,instr(r.parent_ref,':')+1)
    FROM ancestors a JOIN runs r ON r.provider=a.provider AND r.native_ref=a.ref WHERE instr(r.parent_ref,':') > 0
    UNION
    SELECT s.provider,s.parent_ref FROM ancestors a JOIN external_sessions s ON s.provider=a.provider AND s.native_ref=a.ref
    WHERE s.parent_ref IS NOT NULL
  ) SELECT provider || ':' || ref AS key FROM ancestors`).all(JSON.stringify(runs), JSON.stringify(outside)).map(row => String(row.key)))
}

/** Track only open editors. A single named batch shares its ancestry lookup across editors. */
export function managedEditorUpdates(db: DatabaseSync, subscribe: (listener: (event: ChangeEvent) => void) => () => void) {
  const watches = new Set<Watch>()
  let stop: (() => void) | undefined
  function changed(event: ChangeEvent) {
    if (event.kind !== 'sessions' && event.kind !== 'outside') return
    let ancestors: Set<string> | undefined
    for (const { agentId, caller, scope, notify } of watches) {
      if (event.kind === 'sessions' && event.settledAgentIds?.includes(agentId)) {
        notify()
        continue
      }
      if (!scope && !caller) continue
      const ids = event.kind === 'sessions' ? event.runIds : event.outsideIds
      if (ids === undefined || (event.kind === 'outside' && event.sourcesChanged)) {
        if (event.kind !== 'outside' || !event.pairedWithSessions) notify()
      } else if (ids.length && (event.kind === 'sessions' ? ids.some(id => id === caller || id === scope?.runId || scope?.runs?.has(id))
        : ids.some(id => scope?.outside?.has(id)))) notify()
      else if (ids.length && scope?.keys.size) {
        ancestors ??= changedAncestors(db, event.kind === 'sessions' ? ids : [], event.kind === 'outside' ? ids : [])
        if ([...ancestors].some(key => scope.keys.has(key))) notify()
      }
    }
  }
  return {
    watch(watch: Watch) {
      watches.add(watch)
      stop ??= subscribe(changed)
      return () => {
        watches.delete(watch)
        if (watches.size) return
        stop?.()
        stop = undefined
      }
    },
  }
}
