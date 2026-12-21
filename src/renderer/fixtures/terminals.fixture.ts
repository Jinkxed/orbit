import { TERMINAL_CANCELLED, type TerminalInfo, type TerminalKind } from '../../shared/terminal'
import { sessionKey, type SessionRef } from '../../shared/thread'
import type { ChangeEvent, OrbitBridge } from '../../shared/types'

/**
 * The fixture bridge's terminals: no pty, a labeled stand-in that answers like a shell (it echoes what is typed and
 * answers each line), so the panel can be previewed and screenshotted without a process. An agent takes AGENT_START_MS
 * to start, as a real one steps Orbit aside first, so its Starting state (and Cancel) can be seen.
 */
const AGENT_START_MS = 1500

export function fixtureTerminals(emit: (e: ChangeEvent) => void): OrbitBridge['terminals'] {
  const terminals = new Map<string, TerminalInfo>()
  const output = new Map<string, string>()
  const lines = new Map<string, string>()
  const dataListeners = new Set<(id: string, data: string) => void>()
  const write = (id: string, data: string) => {
    output.set(id, (output.get(id) ?? '') + data)
    for (const cb of dataListeners) cb(id, data)
  }
  const listOf = (key: string) => [...terminals.values()].filter((t) => t.key === key)
  const changed = (key: string) => emit({ kind: 'terminals', key, terminals: listOf(key) })
  const prompt = '\x1b[32m~/projects/orbit\x1b[0m $ '
  let n = 0
  /** Makes the session's terminal of `kind`, replacing an ended one. */
  const create = (key: string, kind: TerminalKind): TerminalInfo => {
    const id = `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`
    const t: TerminalInfo = { id, key, kind, running: true, exitCode: null, signal: null, error: null, closed: false, busy: kind === 'agent' }
    for (const [oid, old] of terminals) if (old.key === key && old.kind === kind) terminals.delete(oid)
    terminals.set(id, t)
    output.set(id, '')
    lines.set(id, '')
    changed(key)
    write(id, `\x1b[2mFixture terminal: nothing runs here.\x1b[0m\r\n${prompt}`)
    return t
  }
  /** Agent starts under way, by session key, as main keeps them: an open meanwhile joins one, and cancel ends it. */
  const starting = new Map<string, { started: Promise<TerminalInfo>; cancel: () => void }>()
  const startAgent = (key: string): Promise<TerminalInfo> => {
    const pending = starting.get(key)
    if (pending) return pending.started
    let cancel!: () => void
    const started = new Promise<TerminalInfo>((resolve, reject) => {
      const timer = setTimeout(() => resolve(create(key, 'agent')), AGENT_START_MS)
      cancel = () => {
        clearTimeout(timer)
        reject(new Error(TERMINAL_CANCELLED))
      }
    }).finally(() => starting.delete(key))
    starting.set(key, { started, cancel })
    return started
  }
  return {
    list: async (ref: SessionRef) => listOf(sessionKey(ref)),
    open: async (ref: SessionRef, kind: TerminalKind) => {
      const key = sessionKey(ref)
      const running = listOf(key).find((t) => t.kind === kind && t.running)
      if (running) return running
      return kind === 'agent' ? startAgent(key) : create(key, kind)
    },
    cancel: async (ref: SessionRef) => starting.get(sessionKey(ref))?.cancel(),
    replay: async (id: string) => output.get(id) ?? '',
    close: async (id: string) => {
      const t = terminals.get(id)
      if (!t) return
      if (t.running) terminals.set(id, { ...t, running: false, exitCode: null, signal: 1, closed: true, busy: false })
      else terminals.delete(id)
      changed(t.key)
    },
    input: (id: string, data: string) => {
      if (!terminals.get(id)?.running) return
      for (const ch of data) {
        if (ch === '\r') {
          const line = lines.get(id) ?? ''
          lines.set(id, '')
          write(id, `\r\n${line ? `${line}: fixture command\r\n` : ''}${prompt}`)
        } else if (ch === '\x7f') {
          const line = lines.get(id) ?? ''
          if (line) {
            lines.set(id, line.slice(0, -1))
            write(id, '\b \b')
          }
        } else if (ch >= ' ') {
          lines.set(id, (lines.get(id) ?? '') + ch)
          write(id, ch)
        }
      }
    },
    resize: () => {},
    visible: () => {},
    flow: () => {},
    menu: () => {},
    copyText: () => {},
    onData(cb) {
      dataListeners.add(cb)
      return () => dataListeners.delete(cb)
    },
    onAction: () => () => {},
  }
}
