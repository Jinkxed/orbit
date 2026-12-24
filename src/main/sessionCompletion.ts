import type { DatabaseSync } from 'node:sqlite'
import type { ChangeEvent } from '../shared/types'
import { runLink } from '../shared/orbitLinks'
import type { SessionRef } from '../shared/thread'
import { terminalKey } from '../shared/terminal'
import { clearSessionNotices } from './notifications'
import { resolveSession } from './sessions'
import { transaction } from './store/db'
import { setSessionDone } from './store/todos'
import type { TerminalManager } from './terminal/manager'

export function removeSessionNotices(db: DatabaseSync, session: Parameters<typeof runLink>[0]) {
  const link = runLink(session)
  return link && clearSessionNotices(db, link)
}

/** Desktop and phone marks share a transaction, linked checks, named updates and idle terminal cleanup. */
export function sessionCompletion(db: DatabaseSync, broadcast: (event: ChangeEvent) => void, terminals?: Pick<TerminalManager, 'closeIdle'>) {
  const cleanUp = (refs: SessionRef[]): void => {
    // Clear notices and close idle terminals only after the marks commit. Running jobs continue.
    const keys = new Set<string>()
    let changed = false
    for (const ref of refs) {
      try {
        const resolved = resolveSession(db, ref)
        keys.add(terminalKey('run' in resolved ? resolved.run.id : null, ref))
        if (removeSessionNotices(db, 'run' in resolved ? resolved.run : resolved.outside)) changed = true
      } catch {
        // A session gone meanwhile has no terminals of its own to close.
      }
    }
    if (keys.size) void terminals?.closeIdle(keys)
    if (changed) broadcast({ kind: 'notifications' })
  }

  const save = (refs: SessionRef[], done: boolean): void => {
    const checks = transaction(db, () => {
      let count = 0
      for (const ref of refs) {
        const closed = setSessionDone(db, ref, done)
        if (closed === null) throw new Error('A session is no longer on the board. Try again.')
        count += closed
      }
      return count
    })
    if (checks) broadcast({ kind: 'todos' })
    const outsideIds = refs.filter(r => r.type === 'outside').map(r => r.id)
    const runIds = refs.filter(r => r.type === 'run').map(r => r.id)
    if (outsideIds.length) broadcast({ kind: 'outside', outsideIds })
    if (runIds.length) broadcast({ kind: 'sessions', runIds })
    if (done) cleanUp(refs)
  }

  // A card's single mark also refreshes the row when it disappeared before the click reached main.
  const saveOutside = (id: string, done: boolean): void => {
    const ref = { type: 'outside', id } as const
    if ((setSessionDone(db, ref, done) ?? 0) > 0) broadcast({ kind: 'todos' })
    broadcast({ kind: 'outside', outsideIds: [id] })
    if (done) cleanUp([ref])
  }

  return { save, saveOutside }
}
