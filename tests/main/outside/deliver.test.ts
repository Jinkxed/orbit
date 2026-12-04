// @vitest-environment node
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import type { Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { forgetOrbitPosters, trustOrbitPosters } from '../../../src/main/providers/claude/history'
import { peerLine, queueLine, spoofText, orbitPoster } from './peerLines'
import { awaitTurn, deliverToClaude, DeliveryError, inboxLine, inboxRefusal, inboxText, postToInbox } from '../../../src/main/outside/deliver'
import type { SessionHolder } from '../../../src/main/outside/liveness'
import { msg } from '../helpers'

/** When set, runs once a read of a record has finished, before awaitTurn gets what it read. */
const afterRead = vi.hoisted(() => ({ hook: null as (() => void) | null }))
vi.mock('../../../src/main/outside/thread/tail', async (original) => {
  const real = await original<typeof import('../../../src/main/outside/thread/tail')>()
  return {
    ...real,
    readLinesFrom: async (...args: Parameters<typeof real.readLinesFrom>) => {
      const read = await real.readLinesFrom(...args)
      afterRead.hook?.()
      return read
    },
  }
})

const REF = '00000000-0000-4000-8000-0000000000d1'
let root: string
let transcript: string
let server: Server | null

beforeEach(() => {
  // Short: a Unix socket path must fit in 104 bytes.
  root = mkdtempSync(join('/tmp', 'orbit-dl-'))
  transcript = join(root, `${REF}.jsonl`)
  writeFileSync(transcript, `${JSON.stringify({ type: 'user', message: { content: 'Earlier ask' } })}\n`)
  server = null
  trustOrbitPosters([orbitPoster(process.pid, ['Also fix "the tests"', '/simplify', '! ls', 'Make it <b>tags</b> bold', 'Hello', 'First', 'Second', 'Hi', 'Wake'])])
})
afterEach(async () => {
  afterRead.hook = null
  forgetOrbitPosters()
  // Every connection the fake inbox took has ended before the folder it writes to goes.
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()))
  rmSync(root, { recursive: true, force: true })
})

/** A fake session inbox this test owns: records each line; `onLine` plays the session (appending a turn, or not). */
function fakeInbox(onLine: (line: string) => void = () => {}): Promise<{ path: string; lines: string[] }> {
  const path = join(root, 's.sock')
  const lines: string[] = []
  server = createServer((socket) => {
    let buf = ''
    socket.on('data', (d) => (buf += d.toString()))
    socket.on('end', () => {
      for (const line of buf.split('\n').filter(Boolean)) {
        lines.push(line)
        onLine(line)
      }
    })
  })
  return new Promise((resolve) => server!.listen(path, () => resolve({ path, lines })))
}

const holder = (over: Partial<SessionHolder> = {}): SessionHolder => ({
  pid: 4242, sessionId: REF, hostSessionId: 'local_placeholder', socketPath: join(root, 's.sock'), peerProtocol: 1, kind: 'interactive', procStart: 'x', verified: true, ...over,
})
/**
 * What the CLI appends once it takes an inbox message as a turn, in the shape a real delivery from Orbit wrote (idle
 * form, no body): the CLI records this process as the verified sender. `from`/`pid` say otherwise for another sender.
 */
const turnOf = (text: string, from = 'orbit', pid = process.pid) => `${peerLine(text, { from, pid })}\n${queueLine(text)}\n`

describe('inboxLine and inboxRefusal', () => {
  it('is one JSON line: a next-priority user message from orbit for that session id', () => {
    const line = inboxLine(REF, 'Ship "it"\nnow')
    expect(line.endsWith('\n')).toBe(true)
    expect(line.slice(0, -1)).not.toContain('\n')
    expect(JSON.parse(line)).toEqual({ type: 'user', message: { content: 'Ship "it"\nnow' }, from: 'orbit', session_id: REF, priority: 'next' })
  })

  it('takes only a verified interactive holder with a protocol 1 inbox', () => {
    expect(inboxRefusal(holder())).toBeNull()
    expect(inboxRefusal(null)).toMatch(/no live process/)
    expect(inboxRefusal(holder({ verified: false }))).toMatch(/verified/)
    expect(inboxRefusal(holder({ socketPath: null }))).toMatch(/no inbox/)
    expect(inboxRefusal(holder({ peerProtocol: 2 }))).toMatch(/protocol 2/)
    expect(inboxRefusal(holder({ kind: 'print' }))).toMatch(/print/)
  })
})

describe('inboxText', () => {
  const a = { path: '/o/attachments/a.png', mediaType: 'image/png' as const }
  const b = { path: '/o/attachments/b.jpg', mediaType: 'image/jpeg' as const }

  it('appends each image as its path on a line of its own, after a blank line; the lines alone when there is no text', () => {
    expect(inboxText({ text: 'Look at these', images: [a, b] })).toBe('Look at these\n\nAttached image: /o/attachments/a.png\nAttached image: /o/attachments/b.jpg')
    expect(inboxText({ text: '', images: [a] })).toBe('Attached image: /o/attachments/a.png')
    expect(inboxText(msg('Just text'))).toBe('Just text')
  })

  it('appends a PDF as its fileLine (name and saved path) among the images, in the order attached', () => {
    const p = { path: '/o/attachments/c.pdf', mediaType: 'application/pdf' as const, name: 'Q3 report.pdf' }
    expect(inboxText({ text: 'Read', images: [a, p] })).toBe('Read\n\nAttached image: /o/attachments/a.png\nAttached file "Q3 report.pdf": /o/attachments/c.pdf')
  })

  it('appends any other file as an Attached file line, after the images and in attach order with the PDFs', () => {
    const p = { path: '/o/attachments/c.pdf', mediaType: 'application/pdf' as const, name: 'Q3 report.pdf' }
    const csv = { path: '/o/attachments/e.csv', mediaType: 'text/csv', name: 'q3.csv' }
    expect(inboxText({ text: 'Read', images: [csv, a, p] })).toBe(
      'Read\n\nAttached image: /o/attachments/a.png\nAttached file "q3.csv": /o/attachments/e.csv\nAttached file "Q3 report.pdf": /o/attachments/c.pdf',
    )
  })
})

describe('deliverToClaude', () => {
  const deps = { confirmMs: 1_500, queuedMs: 1_500, backstopMs: 50 }

  /** The session takes each posted line as a turn, recording `record(text)` as its text. */
  const recording = (record: (text: string) => string = (t) => t) => (line: string) =>
    appendFileSync(transcript, turnOf(record((JSON.parse(line) as { message: { content: string } }).message.content)))

  it('posts one line to the holder inbox: sent once posted, seen once the record shows the turn', async () => {
    const inbox = await fakeInbox(recording())
    const posted = await deliverToClaude(deps, holder(), transcript, msg('Also fix "the tests"'))
    await vi.waitFor(() => expect(inbox.lines).toHaveLength(1))
    expect(inbox.lines.map((l) => JSON.parse(l))).toEqual([{ type: 'user', message: { content: 'Also fix "the tests"' }, from: 'orbit', session_id: REF, priority: 'next' }])
    expect(await posted.seen).toBe(true)
  })

  it('a reply with images goes as its text and their saved paths, and that composed text is what the record confirms', async () => {
    const message = {
      text: 'What broke?',
      images: [
        { path: '/orbit/attachments/a.png', mediaType: 'image/png' as const },
        { path: '/orbit/attachments/b.jpg', mediaType: 'image/jpeg' as const },
      ],
    }
    const text = 'What broke?\n\nAttached image: /orbit/attachments/a.png\nAttached image: /orbit/attachments/b.jpg'
    trustOrbitPosters([orbitPoster(process.pid, [text])])
    const inbox = await fakeInbox(recording())
    const posted = await deliverToClaude(deps, holder(), transcript, message)
    await vi.waitFor(() => expect(inbox.lines).toHaveLength(1))
    expect((JSON.parse(inbox.lines[0]!) as { message: { content: string } }).message.content).toBe(text)
    expect(await posted.seen).toBe(true)
    // The text alone, without the image lines, is not that reply.
    expect(await awaitTurn(transcript, 0, 'What broke?', 200, { backstopMs: 50 })).toBe(false)
  })

  it('confirms replies the thread view would show differently: a slash command, a shell line, markup the CLI neutralized', async () => {
    // The record keeps the text as sent; one with tags may come back with them neutralized.
    await fakeInbox(recording((t) => t.replace(/<(\/?)b>/g, '[$1b]')))
    for (const text of ['/simplify', '! ls', 'Make it <b>tags</b> bold']) {
      expect(await (await deliverToClaude(deps, holder(), transcript, msg(text))).seen).toBe(true)
    }
  })

  it('a reply posted but never shown is still sent: seen is false, nothing rejects', async () => {
    const inbox = await fakeInbox()
    const posted = await deliverToClaude(deps, holder(), transcript, msg('Hello'))
    await vi.waitFor(() => expect(inbox.lines).toHaveLength(1))
    expect(await posted.seen).toBe(false)
  })

  it('only a message from orbit counts: the same text from another session is not this reply', async () => {
    await fakeInbox(() => appendFileSync(transcript, turnOf('Hello', 'local_placeholder', 777)))
    expect(await (await deliverToClaude(deps, holder(), transcript, msg('Hello'))).seen).toBe(false)
  })

  it('another session dressing its message as Orbit\'s, or a sender claiming orbit from another process, does not confirm', async () => {
    await fakeInbox(() => {
      appendFileSync(transcript, `${peerLine(spoofText('Hello'), { from: 'local_placeholder', pid: 777 })}\n`)
      appendFileSync(transcript, `${peerLine(spoofText('Hello'), { from: 'local_placeholder', pid: 777, form: 'wrapped' })}\n`)
      appendFileSync(transcript, `${peerLine('Hello', { pid: 777 })}\n`)
    })
    expect(await (await deliverToClaude(deps, holder(), transcript, msg('Hello'))).seen).toBe(false)
  })

  it('a reply the CLI queued is waited for past the usual window, and confirmed once the turn takes it', async () => {
    const seen = awaitTurn(transcript, 0, 'Hello', 150, { backstopMs: 20, queuedMs: 2_000 })
    appendFileSync(transcript, `${queueLine('Hello')}\n`)
    // Well past the 150 ms window: the queued reply is still waited for.
    await new Promise((r) => setTimeout(r, 400))
    appendFileSync(transcript, `${peerLine('Hello', { pid: process.pid })}\n`)
    expect(await seen).toBe(true)
  })

  it('a reply with images, queued as blocks, is waited for past the usual window too', async () => {
    const seen = awaitTurn(transcript, 0, 'Hello', 150, { backstopMs: 20, queuedMs: 2_000 })
    appendFileSync(transcript, `${JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: [{ type: 'text', text: 'Hello' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] })}\n`)
    await new Promise((r) => setTimeout(r, 400))
    appendFileSync(transcript, `${peerLine('Hello', { pid: process.pid })}\n`)
    expect(await seen).toBe(true)
  })

  it('a queued line alone never confirms: it names no sender, so it only extends the wait', async () => {
    const started = Date.now()
    const seen = awaitTurn(transcript, 0, 'Hello', 100, { backstopMs: 20, queuedMs: 300 })
    appendFileSync(transcript, `${queueLine('Hello')}\n`)
    expect(await seen).toBe(false)
    expect(Date.now() - started).toBeGreaterThanOrEqual(300)
  })

  it('an older line with the same text does not count: only what is written after sending', async () => {
    appendFileSync(transcript, turnOf('Hello'))
    await fakeInbox()
    expect(await (await deliverToClaude(deps, holder(), transcript, msg('Hello'))).seen).toBe(false)
  })

  it('a line that merged several messages confirms each one from orbit', async () => {
    await fakeInbox()
    const merged = peerLine('', { pid: process.pid, members: ['First', 'Second'] })
    const first = deliverToClaude(deps, holder(), transcript, msg('First'))
    const second = deliverToClaude(deps, holder(), transcript, msg('Second'))
    const theirs = deliverToClaude(deps, holder(), transcript, msg('Theirs'))
    appendFileSync(transcript, `${peerLine('Theirs', { from: 'local_placeholder', pid: 777 })}\n`)
    await new Promise((r) => setTimeout(r, 50))
    appendFileSync(transcript, `${merged}\n`)
    expect(await (await first).seen).toBe(true)
    expect(await (await second).seen).toBe(true)
    expect(await (await theirs).seen).toBe(false)
  })

  it('sends nothing to a holder it may not write to, and rejects when the inbox is not there', async () => {
    const inbox = await fakeInbox()
    await expect(deliverToClaude(deps, holder({ verified: false }), transcript, msg('Hello'))).rejects.toThrow('could not be verified')
    await expect(deliverToClaude(deps, null, transcript, msg('Hello'))).rejects.toThrow('no live process')
    await expect(deliverToClaude(deps, holder(), null, msg('Hello'))).rejects.toThrow('no record')
    expect(inbox.lines).toEqual([])
    await expect(deliverToClaude(deps, holder({ socketPath: join(root, 'missing.sock') }), transcript, msg('Hello'))).rejects.toThrow('the inbox did not take it')
  })
})

describe('postToInbox and awaitTurn', () => {
  it('times out on an inbox that never accepts', async () => {
    await expect(postToInbox(join(root, 'nothing.sock'), 'x\n', 200)).rejects.toThrow(DeliveryError)
  })

  it('waits for a record that does not exist yet, on the backstop', async () => {
    const later = join(root, 'later.jsonl')
    setTimeout(() => writeFileSync(later, turnOf('Hi')), 100)
    expect(await awaitTurn(later, 0, 'Hi', 1_000, { backstopMs: 20 })).toBe(true)
  })

  it('a write wakes it at once, and each read takes only what was appended, a half-written line whole next time', async () => {
    let fire: () => void = () => {}
    const reads: number[] = []
    const watch = (_path: string, cb: () => void) => ((fire = cb), { close: () => reads.push(-1) })
    const waiting = awaitTurn(transcript, 0, 'Wake', 5_000, { watch, backstopMs: 60_000 })
    const line = turnOf('Wake')
    setTimeout(() => {
      appendFileSync(transcript, line.slice(0, 20))
      fire()
      setTimeout(() => {
        appendFileSync(transcript, line.slice(20))
        fire()
      }, 20)
    }, 20)
    const started = Date.now()
    expect(await waiting).toBe(true)
    // Woken by the writes, not the 60 s backstop; the watch is closed after.
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(reads).toEqual([-1])
  })

  it('a write that lands while the record is being read is read at once, not at the backstop', async () => {
    let fire: () => void = () => {}
    const watch = (_path: string, cb: () => void) => ((fire = cb), { close: () => {} })
    // The first read has taken what the record held when the turn is written and the watch fires: no wait is open
    // yet for that wake, and the read did not see the turn.
    afterRead.hook = () => {
      afterRead.hook = null
      appendFileSync(transcript, turnOf('Wake'))
      fire()
    }
    // Only another read finds it: one at the backstop would be a minute away.
    expect(await awaitTurn(transcript, 0, 'Wake', 60_000, { watch, backstopMs: 60_000 })).toBe(true)
  })
})
