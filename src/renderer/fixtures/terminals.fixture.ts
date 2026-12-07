import type { TerminalInfo, TerminalKind } from '../../shared/terminal'
import { sessionKey, type SessionRef } from '../../shared/thread'
import type { ChangeEvent, OrbitBridge } from '../../shared/types'

/**
 * The fixture bridge's terminals: no pty, a labeled stand-in that answers like a shell (it echoes what is typed and
 * answers each line), so the panel can be previewed and screenshotted without a process.
 */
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
  return {
    list: async (ref: SessionRef) => listOf(sessionKey(ref)),
    open: async (ref: SessionRef, kind: TerminalKind) => {
      const key = sessionKey(ref)
      const running = listOf(key).find((t) => t.kind === kind && t.running)
      if (running) return running
      const id = `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`
      const t: TerminalInfo = { id, key, kind, running: true, exitCode: null, signal: null, error: null, closed: false, busy: kind === 'agent' }
      for (const [oid, old] of terminals) if (old.key === key && old.kind === kind) terminals.delete(oid)
      terminals.set(id, t)
      output.set(id, '')
      lines.set(id, '')
      changed(key)
      write(id, `\x1b[2mFixture terminal: nothing runs here.\x1b[0m\r\n${prompt}`)
      return t
    },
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
    flow: () => {},
    onData(cb) {
      dataListeners.add(cb)
      return () => dataListeners.delete(cb)
    },
  }
}
