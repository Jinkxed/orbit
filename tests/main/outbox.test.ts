// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Outbox, StopUnderWayError } from '../../src/main/outbox'
import { dbPath } from '../../src/main/paths'
import { STOP_UNDER_WAY } from '../../src/main/providers/types'
import { openDb } from '../../src/main/store/db'
import { msg } from './helpers'

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-outbox-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const texts = (box: Outbox, key: string) => box.list(key).map((e) => e.message.text)
const rows = () => (db.prepare('SELECT kind, key, message, error FROM outbox ORDER BY id').all() as { kind: string; key: string; message: string; error: string | null }[]).map((r) => ({ ...r, text: (JSON.parse(r.message) as { text: string }).text }))

describe('Outbox', () => {
  it('keeps each key in the order held, and a second outbox on the same data starts with what the first left', () => {
    const box = new Outbox(db, 'run')
    box.push('a', msg('one'))
    box.push('b', msg('other'))
    box.push('a', { ...msg('/compact'), command: { name: 'compact', args: '' } })
    box.push('a', msg('two'))
    expect(texts(box, 'a')).toEqual(['one', '/compact', 'two'])
    expect(box.keys()).toEqual(['a', 'b'])

    const after = new Outbox(db, 'run')
    expect(texts(after, 'a')).toEqual(['one', '/compact', 'two'])
    expect(after.list('a')[1]!.message.command).toEqual({ name: 'compact', args: '' })
    expect(after.list('a').map((e) => e.state)).toEqual(['waiting', 'waiting', 'waiting'])
    // Each kind keeps its own.
    expect(new Outbox(db, 'outside').keys()).toEqual([])
  })

  it('a removed or recorded entry loses its row; one never stored has none', () => {
    const box = new Outbox(db, 'run')
    const first = box.push('a', msg('one'))
    const second = box.push('a', msg('two'))
    box.push('a', msg('started'), { stored: false })
    expect(rows().map((r) => r.text)).toEqual(['one', 'two'])
    box.recorded(first)
    expect(rows().map((r) => r.text)).toEqual(['two'])
    // Recorded, it stays in line (on its way) until removed.
    expect(texts(box, 'a')).toEqual(['one', 'two', 'started'])
    box.remove('a', second)
    expect(rows()).toEqual([])
    expect(texts(new Outbox(db, 'run'), 'a')).toEqual([])
  })

  it('a failed entry is stored with why, and comes back failed', () => {
    const box = new Outbox(db, 'outside')
    const entry = box.push('s', { ...msg('hello'), shells: [] })
    box.update(entry, { error: 'Spawn failed' })
    expect(entry.state).toBe('failed')
    const after = new Outbox(db, 'outside').list('s')[0]!
    expect(after).toMatchObject({ state: 'failed', error: 'Spawn failed', message: { text: 'hello', shells: [] } })
    box.update(entry, { error: null })
    expect(new Outbox(db, 'outside').list('s')[0]).toMatchObject({ state: 'waiting', error: null })
  })

  it('a Stop closes the gate: pushes are refused, every send in flight aborts, and a send begun meanwhile comes aborted', async () => {
    const box = new Outbox(db, 'run')
    const before = box.sendSignal('a')
    const other = box.sendSignal('b')
    const entry = box.push('a', msg('held'))
    const carrying = box.sendSignal('a', entry)
    expect(entry).toMatchObject({ state: 'sending', send: carrying })
    const stop = Promise.resolve()
    box.closeGate('a', stop)
    expect(box.stopping('a')).toBe(true)
    expect(box.stopOf('a')).toBe(stop)
    expect([before.signal.aborted, carrying.signal.aborted, other.signal.aborted]).toEqual([true, true, false])
    expect(() => box.push('a', msg('more'))).toThrow(StopUnderWayError)
    expect(() => box.push('a', msg('more'))).toThrow(STOP_UNDER_WAY)
    expect(box.sendSignal('a').signal.aborted).toBe(true)
    // Another Stop's promise does not open it; its own does.
    box.openGate('a', Promise.resolve())
    expect(box.stopping('a')).toBe(true)
    box.openGate('a', stop)
    expect(box.stopping('a')).toBe(false)
    expect(box.sendSignal('a').signal.aborted).toBe(false)
    carrying.done()
    expect(entry.send).toBeNull()
  })

  it('a Stop that fails gives back only the sends it caught: one an earlier Stop caught stays stopped', () => {
    const box = new Outbox(db, 'run')
    const early = box.sendSignal('a')
    const first = Promise.resolve()
    box.closeGate('a', first)
    box.openGate('a', first)
    expect(early.stopped).toBe(true)
    const later = box.sendSignal('a')
    const second = Promise.resolve()
    box.closeGate('a', second)
    expect([early.stopped, later.stopped]).toEqual([true, true])
    // One begun while that Stop was under way is given back too.
    const during = box.sendSignal('a')
    expect(during.stopped).toBe(true)
    box.openGate('a', second, true)
    expect([early.stopped, later.stopped, during.stopped]).toEqual([true, false, false])
    // Its signal stays aborted: what had not reached the session by then was refused.
    expect(later.signal.aborted).toBe(true)
  })

  it('runs changes one at a time in the order asked, and settled waits for them, a refused one included', async () => {
    const box = new Outbox(db, 'run')
    const order: string[] = []
    let release!: () => void
    const first = box.inOrder('a', () => new Promise<void>((r) => (release = () => (order.push('first'), r()))))
    const second = box.inOrder('a', async () => {
      order.push('second')
      throw new Error('refused')
    })
    let settled = false
    const waiting = box.settled('a').then(() => (settled = true))
    await new Promise((r) => setTimeout(r, 5))
    expect(order).toEqual([])
    expect(settled).toBe(false)
    release()
    await first
    await expect(second).rejects.toThrow('refused')
    await waiting
    expect(order).toEqual(['first', 'second'])
  })

  it('forget drops every entry of a key and its rows', () => {
    const box = new Outbox(db, 'run')
    box.push('gone', msg('one'))
    box.push('gone', msg('two'))
    expect(box.forget('gone')).toBe(true)
    expect(box.forget('gone')).toBe(false)
    expect(box.keys()).toEqual([])
    expect(rows()).toEqual([])
  })
})
