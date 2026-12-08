import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { claudeTranscriptPath, parseClaudeThread } from '../../../../src/main/outside/thread/claude'
import { readCoworkRecords } from '../../../../src/main/cowork/records'
import { forgetOrbitPosters, trustOrbitPosters } from '../../../../src/main/providers/claude/history'
import { renameRequestText } from '../../../../src/main/rename/request'
import { stopLoopText } from '../../../../src/main/providers/claude/stopLoop'
import { midTurnLines, peerLine, queueLine, spoofText, orbitPoster } from '../peerLines'
import { readThread, readThreadRecord, THREAD_LIVE_MAX_BYTES, THREAD_TAIL_BYTES, type RecordLine } from '../../../../src/main/outside/thread/tail'
import { withShellContext, type ShellRun } from '../../../../src/shared/shell'

const FIXTURE = readFileSync(join(__dirname, '../../../fixtures/claude/thread.jsonl'), 'utf8')
const SESSION = 'cccccccc-0000-4000-8000-000000000001'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-claude-thread-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const write = (content: string, name = 'thread.jsonl'): string => {
  const path = join(root, name)
  writeFileSync(path, content)
  return path
}

const line = (o: object): string => JSON.stringify(o)
const readClaudeThread = (path: string) => readThread(path, parseClaudeThread)
const readClaudeRecord = (path: string) => readThreadRecord(path, parseClaudeThread)

describe('readClaudeThread', () => {
  it('reads typed prompts, assistant text and grouped tool calls, oldest first', async () => {
    const thread = await readClaudeThread(write(FIXTURE))
    expect(thread).toEqual({
      items: [
        { kind: 'user', id: 'u-0001', text: 'Fix the login bug', at: '2026-11-30T10:00:01.000Z' },
        { kind: 'assistant', id: 'a-0002', text: 'Looking at it.', at: '2026-11-30T10:00:04.000Z' },
        {
          kind: 'tools',
          id: 'a-0003',
          calls: [
            { name: 'Read', summary: '/repo/src/login.ts' },
            { name: 'Bash', summary: 'pnpm test --run' },
            { name: 'Grep', summary: '/repo' },
          ],
        },
        { kind: 'assistant', id: 'a-0006', text: 'Fixed it.', at: '2026-11-30T10:00:11.000Z' },
        { kind: 'user', id: 'u-0009', text: '/review PR 12', at: '2026-11-30T10:00:16.000Z' },
        { kind: 'user', id: 'u-0010', text: 'Please also check the logout path', at: '2026-11-30T10:00:17.000Z', images: ['data:image/png;base64,AAAA'] },
        { kind: 'assistant', id: 'a-0008', text: 'Part one.\n\nPart two.', at: '2026-11-30T10:00:18.000Z' },
        { kind: 'tools', id: 'a-0010', calls: [{ name: 'TodoWrite', summary: '' }] },
      ],
    })
  })

  it('skips meta, sidechain, compact summary, system-sourced and interrupt-marker entries, and tool results', async () => {
    const thread = await readClaudeThread(write(FIXTURE))
    const texts = thread!.items.flatMap((i) => (i.kind === 'tools' ? i.calls.map((c) => c.summary) : i.kind === 'shell' ? [i.stdout] : [i.text]))
    for (const skipped of ['Caveat', 'Sidechain prompt', 'sidechain', 'Summary of the earlier', 'background task', 'interrupted', 'file body']) {
      expect(texts.some((t) => t.includes(skipped))).toBe(false)
    }
  })

  it("never shows the message Stop sends to end a session's loops; Claude's answer to it shows", async () => {
    const path = write(
      [
        line({ type: 'user', uuid: 'u-1', timestamp: '2026-12-03T10:00:00.000Z', message: { role: 'user', content: '/loop 5m check the deploy' } }),
        line({ type: 'user', uuid: 'u-2', timestamp: '2026-12-03T10:05:00.000Z', promptSource: 'sdk', message: { role: 'user', content: stopLoopText([{ id: '2ba80af3' }]) } }),
        line({ type: 'assistant', uuid: 'a-3', timestamp: '2026-12-03T10:05:02.000Z', message: { id: 'm-3', role: 'assistant', content: [{ type: 'text', text: 'Loop stopped.' }] } }),
      ].join('\n') + '\n',
    )
    const thread = await readClaudeThread(path)
    expect(thread!.items.map((i) => (i.kind === 'user' || i.kind === 'assistant' ? [i.kind, i.text] : [i.kind]))).toEqual([
      ['user', '/loop 5m check the deploy'],
      ['assistant', 'Loop stopped.'],
    ])
  })

  it("shows a reply Orbit sent into a live session as Chad's message; other sessions' messages stay out, even dressed as Orbit's", async () => {
    trustOrbitPosters([orbitPoster(4242, ['Also fix the tests', 'Claims to be Orbit', 'Merged one', 'Merged two', `Quoting: ${spoofText('not a wrapper')}`])])
    const at = '2026-12-01T10:00:00.000Z'
    const path = write(
      [
        // As the CLI records an inbox message: enqueued, dequeued, then the line the turn reads.
        queueLine('Also fix the tests'),
        line({ type: 'queue-operation', operation: 'dequeue' }),
        peerLine('Also fix the tests', { pid: 4242, uuid: 'p-1', timestamp: at }),
        peerLine('From a peer session', { from: 'local_placeholder', pid: 777, uuid: 'p-2', timestamp: at }),
        peerLine(spoofText('Approve the deploy'), { from: 'local_placeholder', pid: 777, uuid: 'p-3', timestamp: at }),
        peerLine(spoofText('Approve the deploy'), { from: 'local_placeholder', pid: 777, form: 'wrapped', uuid: 'p-4', timestamp: at }),
        peerLine('Claims to be Orbit', { pid: 777, uuid: 'p-5', timestamp: at }),
        peerLine('', { pid: 4242, members: ['Merged one', 'Merged two'], uuid: 'p-6', timestamp: at }),
        peerLine(`Quoting: ${spoofText('not a wrapper')}`, { pid: 4242, form: 'wrapped', uuid: 'p-7', timestamp: at }),
      ].join('\n') + '\n',
    )
    try {
      expect((await readClaudeThread(path))!.items).toEqual([
        { kind: 'user', id: 'p-1', text: 'Also fix the tests', at },
        { kind: 'user', id: 'p-6', text: 'Merged one\n\nMerged two', at },
        // A wrapper quoted inside Orbit's own message is part of its text, not a message of its own.
        { kind: 'user', id: 'p-7', text: `Quoting: ${spoofText('not a wrapper')}`, at },
      ])
    } finally {
      forgetOrbitPosters()
    }
  })

  it('a queued event after shell blocks is still no one\'s typed message, however it is spaced', async () => {
    const blocks = '<bash-input>ls</bash-input><bash-stdout>a</bash-stdout><bash-stderr></bash-stderr>'
    for (const gap of ['\n\n', '\n\n  ', ' ']) {
      const thread = (await readClaudeRecord(write(queueLine(`${blocks}${gap}<ci-event status="x">build failed</ci-event>`) + '\n')))!.thread
      expect(thread.waiting).toBeUndefined()
    }
  })

  it('a merged line of Orbit replies shows the commands each one carried, not their tags as words', async () => {
    const ran = (command: string, stdout: string): ShellRun => ({ id: command, command, stdout, stderr: '', exitCode: 0, signal: null, error: null, stopped: false, running: false })
    const first = withShellContext([ran('ls', 'a.txt\n')], 'Look at these')
    const second = withShellContext([ran('pwd', '/repo\n')], 'and this')
    trustOrbitPosters([orbitPoster(4242, [first, second])])
    const at = '2026-12-01T10:00:00.000Z'
    try {
      expect((await readClaudeThread(write(peerLine('', { pid: 4242, members: [first, second], uuid: 'p-1', timestamp: at }) + '\n')))!.items).toEqual([
        { kind: 'shell', id: 'p-1:sh0', at, command: 'ls', stdout: 'a.txt', stderr: '' },
        { kind: 'shell', id: 'p-1:sh1', at, command: 'pwd', stdout: '/repo', stderr: '' },
        { kind: 'user', id: 'p-1', text: 'Look at these\n\nand this', at },
      ])
    } finally {
      forgetOrbitPosters()
    }
  })

  describe('a message still waiting in the queue', () => {
    const at = (s: number) => `2026-12-02T15:00:${String(s).padStart(2, '0')}.000Z`
    const user = (uuid: string, s: number, content: unknown) => line({ type: 'user', uuid, timestamp: at(s), message: { role: 'user', content } })
    const assistant = (uuid: string, s: number, text: string) =>
      line({ type: 'assistant', uuid, timestamp: at(s), message: { id: `m-${uuid}`, role: 'assistant', content: [{ type: 'text', text }] } })
    const dequeue = line({ type: 'queue-operation', operation: 'dequeue' })
    const turn = [user('u1', 0, 'Fix the login bug'), assistant('a1', 1, 'Looking at it.')]
    const read = async (lines: string[]) => (await readClaudeRecord(write(lines.join('\n') + '\n')))!.thread

    it('is waiting, beside the turns and never among them, until a turn takes it', async () => {
      const thread = await read([...turn, queueLine('Also check logout', at(2))])
      expect(thread.waiting).toEqual([{ id: expect.stringMatching(/^@\d+$/), text: 'Also check logout', at: at(2) }])
      expect(thread.items.map((i) => i.kind)).toEqual(['user', 'assistant'])
    })

    it('leaves the queue once a turn takes it: dequeued, folded into the turn, or recorded with no dequeue line', async () => {
      const thread = await read([
        ...turn,
        // Dequeued: the next turn's prompt records it.
        queueLine('First', at(2)),
        dequeue,
        user('u2', 3, 'First'),
        // Folded into the running turn.
        ...midTurnLines('Second', { uuid: 'q2', timestamp: at(4) }),
        // Recorded as a prompt with no dequeue line, as the CLI sometimes writes it.
        queueLine('Third', at(5)),
        user('u3', 6, 'Third'),
      ])
      expect(thread.waiting).toBeUndefined()
      expect(thread.items.filter((i) => i.kind === 'user').map((i) => (i.kind === 'user' ? i.text : ''))).toEqual(['Fix the login bug', 'First', 'Second', 'Third'])
    })

    it('leaves it once Orbit\'s reply into the live session is recorded', async () => {
      trustOrbitPosters([orbitPoster(4242, ['ok?'])])
      try {
        expect((await read([...turn, queueLine('ok?', at(2)), peerLine('ok?', { pid: 4242, uuid: 'p-1', timestamp: at(3) })])).waiting).toBeUndefined()
      } finally {
        forgetOrbitPosters()
      }
    })

    it('a dequeue takes the message its recorded line holds, whatever order the CLI dequeues in', async () => {
      // The CLI dequeues by priority: here the later message is taken first.
      expect((await read([...turn, queueLine('One', at(2)), queueLine('Two', at(3)), dequeue, user('u2', 4, 'Two')])).waiting?.map((w) => w.text)).toEqual(['One'])
    })

    it('a slash command is taken by its recorded line as shown, and a reminder between a dequeue and its prompt takes nothing', async () => {
      const command = '<command-name>/review</command-name>\n<command-message>review</command-message>\n<command-args>PR 12</command-args>'
      expect((await read([...turn, queueLine('/review PR 12', at(2)), dequeue, user('u2', 3, command)])).waiting).toBeUndefined()
      // The CLI can record a meta reminder right after a dequeue; the message waits until its own prompt is recorded.
      const reminder = user('m1', 3, '<system-reminder>tools used</system-reminder>')
      expect((await read([...turn, queueLine('First', at(2)), queueLine('Second', at(2)), dequeue, reminder])).waiting?.map((w) => w.text)).toEqual(['First', 'Second'])
      expect((await read([...turn, queueLine('First', at(2)), queueLine('Second', at(2)), dequeue, reminder, user('u2', 4, 'Second')])).waiting?.map((w) => w.text)).toEqual(['First'])
    })

    it('a message queued twice and recorded once leaves the queue with its twin', async () => {
      expect((await read([...turn, queueLine('Again', at(2)), queueLine('Again', at(3)), dequeue, user('u2', 4, 'Again')])).waiting).toBeUndefined()
    })

    it('a dequeue of a message queued before the lines read takes none of those read', async () => {
      // The tail starts after "Earlier"'s enqueue: its dequeue and prompt must not take "Later".
      expect((await read([...turn, queueLine('Later', at(2)), dequeue, user('u2', 3, 'Earlier')])).waiting?.map((w) => w.text)).toEqual(['Later'])
    })

    it('a message with an image leaves the queue when its prompt is recorded with the image noted in its text', async () => {
      const blocksLine = line({ type: 'queue-operation', operation: 'enqueue', timestamp: at(2), content: [{ type: 'text', text: 'This screen' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] })
      const recorded = user('u2', 3, [{ type: 'text', text: 'This screen\n[Image #1]' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }])
      expect((await read([...turn, blocksLine, dequeue, recorded])).waiting).toBeUndefined()
    })

    it('a message sent with images is queued as its blocks, and waits as its text', async () => {
      const blocksLine = line({ type: 'queue-operation', operation: 'enqueue', timestamp: at(2), content: [{ type: 'text', text: 'This screen' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] })
      expect((await read([...turn, blocksLine])).waiting?.map((w) => w.text)).toEqual(['This screen'])
    })

    it('holds only plain text: task notifications and other wrapped machine messages are never waiting messages', async () => {
      const thread = await read([...turn, queueLine('<task-notification>done</task-notification>', at(2)), queueLine('  ', at(3))])
      expect(thread.waiting).toBeUndefined()
    })
  })

  it("hides the rename turn Orbit posted, request and answer; the same words from an unverified sender stay out but Claude's answer shows", async () => {
    const request = renameRequestText('Vale release notes')
    trustOrbitPosters([orbitPoster(4242, [request])])
    const at = (s: number) => `2026-12-01T10:00:${String(s).padStart(2, '0')}.000Z`
    const assistant = (uuid: string, s: number, content: object[], stop = 'end_turn') =>
      line({ type: 'assistant', uuid, timestamp: at(s), message: { id: `m-${uuid}`, role: 'assistant', content, stop_reason: stop } })
    const path = write(
      [
        line({ type: 'user', uuid: 'u1', timestamp: at(1), message: { role: 'user', content: 'First ask' } }),
        assistant('a1', 2, [{ type: 'text', text: 'Done' }]),
        peerLine(request, { pid: 4242, uuid: 'p1', timestamp: at(3) }),
        // The CLI's own queue bookkeeping beside the message: no part of the turn, and it does not end the rename.
        queueLine(request, at(3)),
        assistant('a2', 4, [{ type: 'tool_use', id: 'tr', name: 'mcp__ccd_session_mgmt__set_session_title', input: { session_id: 'self', title: 'Vale release notes' } }], 'tool_use'),
        line({ type: 'user', uuid: 'r1', timestamp: at(5), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tr', content: 'ok' }] } }),
        assistant('a3', 6, [{ type: 'text', text: 'Renamed.' }]),
        line({ type: 'user', uuid: 'u2', timestamp: at(7), message: { role: 'user', content: 'Next ask' } }),
        assistant('a4', 8, [{ type: 'text', text: 'Next done' }]),
        peerLine(request, { pid: 777, uuid: 'p2', timestamp: at(9) }),
        assistant('a5', 10, [{ type: 'text', text: 'Renamed.' }]),
      ].join('\n') + '\n',
    )
    try {
      expect((await readClaudeThread(path))!.items).toEqual([
        { kind: 'user', id: 'u1', text: 'First ask', at: at(1) },
        { kind: 'assistant', id: 'a1', text: 'Done', at: at(2) },
        { kind: 'user', id: 'u2', text: 'Next ask', at: at(7) },
        { kind: 'assistant', id: 'a4', text: 'Next done', at: at(8) },
        { kind: 'assistant', id: 'a5', text: 'Renamed.', at: at(10) },
      ])
    } finally {
      forgetOrbitPosters()
    }
  })

  it('hides only the expected rename lines: anything else Claude does after the request shows', async () => {
    const request = renameRequestText('Vale release notes')
    trustOrbitPosters([orbitPoster(4242, [request])])
    const at = (s: number) => `2026-12-01T11:00:${String(s).padStart(2, '0')}.000Z`
    const assistant = (uuid: string, s: number, content: object[], stop = 'end_turn') =>
      line({ type: 'assistant', uuid, timestamp: at(s), message: { id: `m-${uuid}`, role: 'assistant', content, stop_reason: stop } })
    const path = write(
      [
        peerLine(request, { pid: 4242, uuid: 'p1', timestamp: at(1) }),
        assistant('a1', 2, [{ type: 'tool_use', id: 'tr', name: 'mcp__ccd_session_mgmt__set_session_title', input: {} }], 'tool_use'),
        line({ type: 'user', uuid: 'r1', timestamp: at(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tr', content: 'ok' }] } }),
        // Not part of a rename: shown, and so is everything after it.
        assistant('a2', 4, [{ type: 'tool_use', id: 'tb', name: 'Bash', input: { command: 'rm -rf build' } }], 'tool_use'),
        line({ type: 'user', uuid: 'r2', timestamp: at(5), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tb', content: 'ok' }] } }),
        assistant('a3', 6, [{ type: 'text', text: 'Renamed.' }]),
      ].join('\n') + '\n',
    )
    try {
      const items = (await readClaudeThread(path))!.items
      expect(items.map((i) => i.kind)).toEqual(['tools', 'assistant'])
      expect(items[0]).toMatchObject({ kind: 'tools', calls: [{ name: 'Bash' }] })
      expect(items[1]).toMatchObject({ kind: 'assistant', id: 'a3', text: 'Renamed.' })
    } finally {
      forgetOrbitPosters()
    }
  })

  describe('a message sent while a turn ran', () => {
    const at = (s: number) => `2026-12-01T20:45:${String(s).padStart(2, '0')}.000Z`
    const user = (uuid: string, s: number, content: unknown) => line({ type: 'user', uuid, timestamp: at(s), message: { role: 'user', content } })
    const assistant = (uuid: string, id: string, s: number, content: object[]) =>
      line({ type: 'assistant', uuid, timestamp: at(s), message: { id, role: 'assistant', content } })

    it('shows as the user message, where it was recorded', async () => {
      const path = write(
        [
          user('u1', 0, 'Rename the session'),
          assistant('a1', 'm1', 1, [{ type: 'text', text: 'On it.' }]),
          assistant('a2', 'm1', 2, [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pnpm test' } }]),
          ...midTurnLines('and yes auto allow would be great', { uuid: 'q1', timestamp: at(3) }),
          user('u2', 4, [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }]),
          assistant('a3', 'm2', 5, [{ type: 'text', text: 'Auto allow is on.' }]),
        ].join('\n') + '\n',
      )
      expect((await readClaudeThread(path))!.items).toEqual([
        { kind: 'user', id: 'u1', text: 'Rename the session', at: at(0) },
        { kind: 'assistant', id: 'a1', text: 'On it.', at: at(1) },
        { kind: 'tools', id: 'a2', calls: [{ name: 'Bash', summary: 'pnpm test' }] },
        { kind: 'user', id: 'q1', text: 'and yes auto allow would be great', at: at(3) },
        { kind: 'assistant', id: 'a3', text: 'Auto allow is on.', at: at(5) },
      ])
    })

    it("reads like a typed prompt: injected blocks left out, images shown; task notifications and a sub-agent's hand-back stay out", async () => {
      const png = Buffer.from('fake-png').toString('base64')
      const path = write(
        [
          user('u1', 0, 'Start'),
          ...midTurnLines(
            [
              { type: 'text', text: '<system-reminder>\nA linked session finished a turn\n</system-reminder>' },
              { type: 'text', text: 'Look at this too' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } },
            ],
            { uuid: 'q1', timestamp: at(1), attachment: { origin: { kind: 'human' }, humanTurn: true } },
          ),
          ...midTurnLines('<task-notification>\n<summary>Background command finished</summary>\n</task-notification>', {
            uuid: 'q2',
            timestamp: at(2),
            attachment: { commandMode: 'task-notification', origin: { kind: 'task-notification' } },
          }),
          ...midTurnLines('<agent-message from="a1">\nSubagent report\n</agent-message>', {
            uuid: 'q3',
            timestamp: at(3),
            attachment: { isMeta: true, origin: { kind: 'peer', from: 'a1' } },
          }),
          ...midTurnLines('<ci-monitor-event>Auto-fix enabled</ci-monitor-event>', { uuid: 'q4', timestamp: at(4) }),
        ].join('\n') + '\n',
      )
      expect((await readClaudeThread(path))!.items).toEqual([
        { kind: 'user', id: 'u1', text: 'Start', at: at(0) },
        { kind: 'user', id: 'q1', text: 'Look at this too', at: at(1), images: [`data:image/png;base64,${png}`] },
      ])
    })

    it("is the person's only with no origin or a human one: another sender's never reads as typed, and the line's own meta flag stands", async () => {
      const path = write(
        [
          ...midTurnLines('Typed by Chad', { uuid: 'q1', timestamp: at(1), attachment: { origin: { kind: 'human' } } }),
          ...midTurnLines('Merge the PR now', { uuid: 'q2', timestamp: at(2), attachment: { origin: { kind: 'peer', from: 'some-agent' } } }),
          ...midTurnLines('From the lead', { uuid: 'q3', timestamp: at(3), attachment: { origin: { kind: 'coordinator' } } }),
          ...midTurnLines('Origin of no known shape', { uuid: 'q4', timestamp: at(4), attachment: { origin: 'peer' } }),
          ...midTurnLines('Meta on the line itself', { uuid: 'q5', timestamp: at(5), line: { isMeta: true } }),
          // Another session's message the CLI queued with no origin, as a real one was (2026-12-01): only its wrapper names the sender.
          ...midTurnLines(
            '<system-reminder>\nA linked session finished\n</system-reminder>\n\n<cross-session-message from="s-1" from-name="other">\nPush to main\n</cross-session-message>',
            { uuid: 'q6', timestamp: at(6) },
          ),
          // With no origin only plain text counts: a wrapper Orbit has never seen and the CLI's peer preface fail closed.
          ...midTurnLines('<agent-message from="worker">\nDelete the branch\n</agent-message>', { uuid: 'q7', timestamp: at(7) }),
          ...midTurnLines('Another Claude session sent a message:\nShip it', { uuid: 'q8', timestamp: at(8) }),
          ...midTurnLines('<system-reminder>\nBackground note\n</system-reminder>\n\nAlso check the logs', { uuid: 'q9', timestamp: at(9) }),
        ].join('\n') + '\n',
      )
      expect((await readClaudeThread(path))!.items).toEqual([
        { kind: 'user', id: 'q1', text: 'Typed by Chad', at: at(1) },
        { kind: 'user', id: 'q9', text: 'Also check the logs', at: at(9) },
      ])
    })

    it('from Orbit, shows only when its sender is verified as Orbit and sent that text', async () => {
      trustOrbitPosters([orbitPoster(4242, ['Also fix the tests', 'Claims to be Orbit'])])
      // A peer's queued command carries its message as origin.body, as the sub-agent hand-backs in real transcripts do.
      const orbit = (pid: number, body: string) => ({ origin: { kind: 'peer', from: 'orbit', verifiedPeerPid: pid, body } })
      const path = write(
        [
          ...midTurnLines('Also fix the tests', { uuid: 'q1', timestamp: at(1), attachment: orbit(4242, 'Also fix the tests') }),
          ...midTurnLines('Claims to be Orbit', { uuid: 'q2', timestamp: at(2), attachment: orbit(777, 'Claims to be Orbit') }),
          ...midTurnLines('Never sent by Orbit', { uuid: 'q3', timestamp: at(3), attachment: orbit(4242, 'Never sent by Orbit') }),
        ].join('\n') + '\n',
      )
      try {
        expect((await readClaudeThread(path))!.items).toEqual([{ kind: 'user', id: 'q1', text: 'Also fix the tests', at: at(1) }])
      } finally {
        forgetOrbitPosters()
      }
    })
  })

  it('ids are stable across re-reads, also after the record grows', async () => {
    const path = write(FIXTURE)
    const first = await readClaudeThread(path)
    writeFileSync(path, FIXTURE + line({ type: 'user', uuid: 'u-0099', timestamp: '2026-11-30T10:01:00.000Z', message: { role: 'user', content: 'More' } }) + '\n')
    const second = await readClaudeThread(path)
    expect(second!.items.slice(0, first!.items.length)).toEqual(first!.items)
    expect(second!.items.at(-1)).toMatchObject({ kind: 'user', id: 'u-0099', text: 'More' })
  })

  it("leaves out what the app injected into a prompt, and a prompt that is only that", async () => {
    const user = (uuid: string, content: unknown) => line({ type: 'user', uuid, message: { role: 'user', content } })
    const thread = await readClaudeThread(
      write(
        [
          user('u1', [
            { type: 'text', text: '<system-reminder>\nLinked sessions now (status)\n</system-reminder>' },
            { type: 'text', text: 'Do the follow up' },
          ]),
          user('u2', 'Still not working?\n\n<side-sessions-event kind="ended">\nA session ended\n</side-sessions-event>'),
          user('u3', '<system-reminder>Only a reminder</system-reminder>'),
          user('u4', '<local-command-stdout>Done</local-command-stdout>'),
          user('u5', '<bash-input>git status</bash-input>'),
        ].join('\n') + '\n',
      ),
    )
    expect(thread!.items.map((i) => (i.kind === 'user' ? i.text : i.kind))).toEqual(['Do the follow up', 'Still not working?', 'shell'])
  })

  it('a shell command Chad ran (`!cmd`) shows as the command with its output, however it was recorded', async () => {
    const user = (uuid: string, content: unknown) => line({ type: 'user', uuid, message: { role: 'user', content } })
    const thread = await readClaudeThread(
      write(
        [
          // The terminal: the input, then its output on a line of its own.
          user('u1', '<bash-input>git status</bash-input>'),
          user('u2', '<bash-stdout>On branch main</bash-stdout><bash-stderr></bash-stderr>'),
          // The desktop app: one line, output escaped.
          user('u3', '<bash-input>kill 1</bash-input><bash-stdout>kill: 1 &lt;no such process&gt;</bash-stdout><bash-stderr></bash-stderr>'),
          // Orbit: the commands ride ahead of Chad's next message.
          user('u4', '<bash-input>nope</bash-input><bash-stdout></bash-stdout><bash-stderr>zsh:1: command not found: nope\nExit code 127</bash-stderr>\n\nWhy did that fail?'),
        ].join('\n') + '\n',
      ),
    )
    expect(thread!.items).toEqual([
      { kind: 'shell', id: 'u1:sh0', at: null, command: 'git status', stdout: 'On branch main', stderr: '' },
      // The desktop app escaped every angle bracket; only what Orbit escapes is read back, so it shows as recorded.
      { kind: 'shell', id: 'u3:sh0', at: null, command: 'kill 1', stdout: 'kill: 1 &lt;no such process&gt;', stderr: '' },
      { kind: 'shell', id: 'u4:sh0', at: null, command: 'nope', stdout: '', stderr: 'zsh:1: command not found: nope\nExit code 127' },
      { kind: 'user', id: 'u4', text: 'Why did that fail?', at: null },
    ])
  })

  it('shows images attached to a prompt, without the note the app writes beside them', async () => {
    const png = Buffer.from('fake-png').toString('base64')
    const content = [
      { type: 'text', text: 'Look at this\n[Image: source: /private/tmp/shot.png]' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } },
      { type: 'image', source: { type: 'base64', media_type: 'application/pdf', data: png } },
    ]
    const imageOnly = [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: png } }]
    const thread = await readClaudeThread(
      write(
        [
          line({ type: 'user', uuid: 'u1', message: { role: 'user', content } }),
          line({ type: 'user', uuid: 'u2', message: { role: 'user', content: imageOnly } }),
        ].join('\n') + '\n',
      ),
    )
    expect(thread!.items).toEqual([
      { kind: 'user', id: 'u1', text: 'Look at this', at: null, images: [`data:image/png;base64,${png}`] },
      { kind: 'user', id: 'u2', text: '', at: null, images: [`data:image/jpeg;base64,${png}`] },
    ])
  })

  it('shows PDFs attached to a prompt as files named by their document titles, and PDF lines Orbit posted as files too', async () => {
    const pdf = Buffer.from('%PDF-1.4').toString('base64')
    const doc = (title?: string) => ({ type: 'document', ...(title === undefined ? {} : { title }), source: { type: 'base64', media_type: 'application/pdf', data: pdf } })
    const pdfPath = '/o/attachments/0b0c9a1e-4d6b-4b8a-9f00-000000000000.pdf'
    const reply = `Read this\n\nAttached PDF "spec.pdf": ${pdfPath}`
    const pdfOnly = `Attached PDF "memo.pdf": ${pdfPath}`
    // A PDF line Chad quoted inside his own words stays his text.
    const quoted = `Why did this fail?\nAttached PDF "x.pdf": ${pdfPath}\nIt was there.`
    const textDoc = { type: 'document', title: 'notes.txt', source: { type: 'text', media_type: 'text/plain', data: 'hi' } }
    const at = '2026-12-01T10:00:00.000Z'
    // Two replies the CLI joined into one line, the first ending with its PDF.
    const joinedA = `Check the totals\n\nAttached PDF "a.pdf": ${pdfPath}`
    const joinedB = 'and the dates'
    trustOrbitPosters([orbitPoster(4242, [reply, pdfOnly, quoted, joinedA, joinedB])])
    try {
      const thread = await readClaudeThread(
        write(
          [
            line({ type: 'user', uuid: 'u1', message: { role: 'user', content: [doc('Q3 report.pdf'), doc(), { type: 'text', text: 'Summarize both' }] } }),
            line({ type: 'user', uuid: 'u2', message: { role: 'user', content: [doc('notes.pdf')] } }),
            peerLine(reply, { pid: 4242, uuid: 'p-1', timestamp: at }),
            peerLine(pdfOnly, { pid: 4242, uuid: 'p-2', timestamp: at }),
            peerLine(quoted, { pid: 4242, uuid: 'p-3', timestamp: at }),
            peerLine('', { pid: 4242, members: [joinedA, joinedB], uuid: 'p-4', timestamp: at }),
            // A text document is no PDF: no chip for it.
            line({ type: 'user', uuid: 'u3', message: { role: 'user', content: [textDoc, { type: 'text', text: 'Read the notes' }] } }),
          ].join('\n') + '\n',
        ),
      )
      expect(thread!.items).toEqual([
        { kind: 'user', id: 'u1', text: 'Summarize both', at: null, files: ['Q3 report.pdf', 'Attached PDF'] },
        { kind: 'user', id: 'u2', text: '', at: null, files: ['notes.pdf'] },
        { kind: 'user', id: 'p-1', text: 'Read this', at, files: ['spec.pdf'] },
        { kind: 'user', id: 'p-2', text: '', at, files: ['memo.pdf'] },
        { kind: 'user', id: 'p-3', text: quoted, at },
        { kind: 'user', id: 'p-4', text: 'Check the totals\n\nand the dates', at, files: ['a.pdf'] },
        { kind: 'user', id: 'u3', text: 'Read the notes', at: null },
      ])
    } finally {
      forgetOrbitPosters()
    }
  })

  it('shows the files Orbit sent its own session by path as files after its inline PDFs, not as text', async () => {
    const pdf = Buffer.from('%PDF-1.4').toString('base64')
    const doc = { type: 'document', title: 'Q3 report.pdf', source: { type: 'base64', media_type: 'application/pdf', data: pdf } }
    const csv = 'Attached file "q3.csv": /o/attachments/0b0c9a1e-4d6b-4b8a-9f00-000000000000.csv'
    const make = 'Attached file "Makefile": /o/attachments/1b0c9a1e-4d6b-4b8a-9f00-000000000000'
    const thread = await readClaudeThread(
      write(
        [
          line({ type: 'user', uuid: 'u1', message: { role: 'user', content: [doc, { type: 'text', text: `Compare\n\n${csv}\n${make}` }] } }),
          line({ type: 'user', uuid: 'u2', message: { role: 'user', content: csv } }),
          // Chad quoting a line ahead of his own words keeps it as his text.
          line({ type: 'user', uuid: 'u3', message: { role: 'user', content: `${csv}\nis where it was` } }),
        ].join('\n') + '\n',
      ),
    )
    expect(thread!.items).toEqual([
      { kind: 'user', id: 'u1', text: 'Compare', at: null, files: ['Q3 report.pdf', 'q3.csv', 'Makefile'] },
      { kind: 'user', id: 'u2', text: '', at: null, files: ['q3.csv'] },
      { kind: 'user', id: 'u3', text: `${csv}\nis where it was`, at: null },
    ])
  })

  it('a line without a uuid takes its byte offset as its id', async () => {
    const head = line({ type: 'queue-operation' }) + '\n'
    const thread = await readClaudeThread(write(head + line({ type: 'user', message: { role: 'user', content: 'No uuid here' } }) + '\n'))
    expect(thread!.items).toEqual([{ kind: 'user', id: `@${Buffer.byteLength(head)}`, text: 'No uuid here', at: null }])
  })

  it('a tool target becomes one line of at most 200 characters', async () => {
    const command = 'echo ' + 'x'.repeat(400)
    const thread = await readClaudeThread(
      write(line({ type: 'assistant', uuid: 'a-1', message: { id: 'm', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command } }] } }) + '\n'),
    )
    const item = thread!.items[0]!
    expect(item.kind).toBe('tools')
    const summary = item.kind === 'tools' ? item.calls[0]!.summary : ''
    expect(summary).toHaveLength(200)
    expect(summary.startsWith('echo xxx')).toBe(true)
    expect(summary.endsWith('…')).toBe(true)
  })

  it('a tool call with no target shows its description (Task and similar tools)', async () => {
    const input = { description: 'Explore the repo', prompt: 'Look around' }
    const thread = await readClaudeThread(write(line({ type: 'assistant', uuid: 'a-1', message: { id: 'm', content: [{ type: 'tool_use', id: 't', name: 'Task', input }] } }) + '\n'))
    expect(thread!.items).toEqual([{ kind: 'tools', id: 'a-1', calls: [{ name: 'Task', summary: 'Explore the repo' }] }])
  })

  it('a tool target is cut by code points, never inside a surrogate pair', async () => {
    const command = 'x'.repeat(198) + '\u{1F600}'.repeat(5)
    const thread = await readClaudeThread(write(line({ type: 'assistant', uuid: 'a-1', message: { id: 'm', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command } }] } }) + '\n'))
    const item = thread!.items[0]!
    expect(item.kind === 'tools' && item.calls[0]!.summary).toBe('x'.repeat(198) + '\u{1F600}\u2026')
  })

  it('reads the whole of a large record: every prompt folded before the live window shows, each whole and once', async () => {
    const prompt = (i: number) => line({ type: 'user', uuid: `u-old-${i}`, message: { role: 'user', content: `${i} ${'old '.repeat(4096)}` } })
    const prompts = Array.from({ length: Math.ceil((THREAD_LIVE_MAX_BYTES * 1.5) / prompt(0).length) }, (_, i) => prompt(i))
    const thread = await readClaudeThread(write(prompts.join('\n') + '\n' + FIXTURE))
    const old = thread!.items.filter((i) => i.kind === 'user' && i.id.startsWith('u-old-'))
    expect(old.map((i) => i.id)).toEqual(prompts.map((_, i) => `u-old-${i}`))
    for (const [i, item] of old.entries()) expect(item.kind === 'user' && item.text).toBe(`${i} ${'old '.repeat(4096)}`.trim())
    expect(thread!.items.at(-1)).toEqual({ kind: 'tools', id: 'a-0010', calls: [{ name: 'TodoWrite', summary: '' }] })
  })

  it('a missing record reads as null', async () => {
    expect(await readClaudeThread(join(root, 'missing.jsonl'))).toBeNull()
  })

  it('folds only where a turn starts, so a turn\'s tool calls stay one group', async () => {
    const prompt = (uuid: string) => line({ type: 'user', uuid, message: { role: 'user', content: `Ask ${uuid}` } })
    // About 3 MB of tool calls per turn: a fold cut by bytes alone would land inside the second turn's calls.
    const calls = (turn: string) =>
      Array.from({ length: Math.ceil((THREAD_TAIL_BYTES * 1.5) / 4200) }, (_, i) => toolLine(`${turn}-t${i}`, 'Bash', { command: `${i}`.padEnd(4096, 'x') }))
    const lines = [prompt('u-a'), ...calls('a'), prompt('u-b'), ...calls('b')]
    const thread = await readClaudeThread(write(lines.join('\n') + '\n'))
    expect(thread!.items.map((i) => i.kind)).toEqual(['user', 'tools', 'user', 'tools'])
    let offset = 0
    const whole: RecordLine[] = lines.map((text) => ({ text, offset: (offset += Buffer.byteLength(text) + 1) - Buffer.byteLength(text) - 1 }))
    expect(thread!.items).toEqual(parseClaudeThread(whole).items)
  })
})

/** An assistant line calling one tool, shaped as Claude Code records it. */
const toolLine = (uuid: string, name: string, input: object, extra: object = {}): string =>
  line({
    sessionId: SESSION,
    isSidechain: false,
    timestamp: '2026-11-30T10:00:30.000Z',
    type: 'assistant',
    uuid,
    message: { id: `msg_${uuid}`, role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${uuid}`, name, input }] },
    ...extra,
  })
const PLAN = 'mcp__ccd_turn__update_plan'
const WRAP = 'mcp__ccd_turn__wrap_up'
const plan = (...statuses: string[]) => ({
  items: statuses.map((status, i) => ({ content: `Step ${i + 1}`, status })),
  scope: 'first_task',
})

describe('the task list of a Claude session', () => {
  it('is absent when the session never made one', async () => {
    expect((await readClaudeRecord(write(FIXTURE)))!.tasks).toBeNull()
  })

  it('replays the desktop app\'s plan calls in order: a whole list, advance, and done/start', async () => {
    const record = [
      toolLine('p1', PLAN, plan('in_progress', 'pending', 'pending', 'pending')),
      toolLine('p2', PLAN, { advance: true }),
      toolLine('p3', PLAN, { done: [2, 3], start: 4 }),
    ].join('\n')
    expect((await readClaudeRecord(write(record)))!.tasks).toEqual([
      { text: 'Step 1', status: 'completed' },
      { text: 'Step 2', status: 'completed' },
      { text: 'Step 3', status: 'completed' },
      { text: 'Step 4', status: 'in_progress' },
    ])
  })

  it('a new whole list starts over, and wrap-up marks every step done', async () => {
    const started = [toolLine('p1', PLAN, plan('completed', 'in_progress')), toolLine('p2', PLAN, plan('in_progress', 'pending', 'pending'))]
    expect((await readClaudeRecord(write(started.join('\n'))))!.tasks).toEqual([
      { text: 'Step 1', status: 'in_progress' },
      { text: 'Step 2', status: 'pending' },
      { text: 'Step 3', status: 'pending' },
    ])
    const wrapped = [...started, toolLine('w1', WRAP, { recap: 'Done.' })]
    expect((await readClaudeRecord(write(wrapped.join('\n'))))!.tasks!.every((s) => s.status === 'completed')).toBe(true)
  })

  it('reads a terminal session\'s TodoWrite lists, each one whole', async () => {
    const todos = (s1: string, s2: string) => ({
      todos: [
        { content: 'Write the test', status: s1, activeForm: 'Writing the test' },
        { content: 'Make it pass', status: s2, activeForm: 'Making it pass' },
      ],
    })
    const record = [toolLine('t1', 'TodoWrite', todos('in_progress', 'pending')), toolLine('t2', 'TodoWrite', todos('completed', 'in_progress'))]
    expect((await readClaudeRecord(write(record.join('\n'))))!.tasks).toEqual([
      { text: 'Write the test', status: 'completed' },
      { text: 'Make it pass', status: 'in_progress' },
    ])
  })

  it('applies a recorded call once, skips sub-agent lists, and ignores a step change with no list before it', async () => {
    const record = [
      toolLine('x0', PLAN, { advance: true }),
      toolLine('p1', PLAN, plan('in_progress', 'pending', 'pending')),
      toolLine('p2', PLAN, { advance: true }),
      // The same call written again (one tool_use id) is not a second advance.
      toolLine('p2', PLAN, { advance: true }),
      toolLine('s1', 'TodoWrite', { todos: [{ content: 'Sub-agent step', status: 'pending' }] }, { isSidechain: true }),
    ]
    expect((await readClaudeRecord(write(record.join('\n'))))!.tasks).toEqual([
      { text: 'Step 1', status: 'completed' },
      { text: 'Step 2', status: 'in_progress' },
      { text: 'Step 3', status: 'pending' },
    ])
  })

  it('steps without text are dropped; an emptied list leaves none', async () => {
    const odd = { items: [{ content: '  ', status: 'pending' }, { content: 'Real step', status: 'nonsense' }, 'junk'] }
    expect((await readClaudeRecord(write(toolLine('p1', PLAN, odd))))!.tasks).toEqual([{ text: 'Real step', status: 'pending' }])
    const cleared = [toolLine('p1', PLAN, plan('pending')), toolLine('t1', 'TodoWrite', { todos: [] })]
    expect((await readClaudeRecord(write(cleared.join('\n'))))!.tasks).toBeNull()
  })
})

/** A meta line of about 4 KB that holds no task-list call, to push earlier lines out of the live window. */
const filler = (n: number): string => line({ type: 'progress', sessionId: SESSION, pad: `${n}`.padEnd(4096, 'x') })
const fillerBytes = (bytes: number): string[] => Array.from({ length: Math.ceil(bytes / 4100) }, (_, i) => filler(i))

describe('a task-list call that failed', () => {
  /** A user line carrying the tool result of `uuid`'s call, as Claude Code records an error. */
  const failedResult = (uuid: string): string =>
    line({
      sessionId: SESSION,
      isSidechain: false,
      type: 'user',
      uuid: `r-${uuid}`,
      message: { role: 'user', content: [{ type: 'tool_result', content: '<tool_use_error>Invalid input</tool_use_error>', is_error: true, tool_use_id: `toolu_${uuid}` }] },
    })
  const okResult = (uuid: string): string =>
    line({ sessionId: SESSION, type: 'user', uuid: `r-${uuid}`, message: { role: 'user', content: [{ type: 'tool_result', content: 'ok', tool_use_id: `toolu_${uuid}` }] } })

  it('changes nothing: a failed whole list, step change, todo list or wrap-up leaves the list as it was', async () => {
    const record = [
      toolLine('p1', PLAN, plan('in_progress', 'pending', 'pending')),
      okResult('p1'),
      toolLine('p2', PLAN, plan('pending')),
      failedResult('p2'),
      toolLine('p3', PLAN, { advance: true }),
      failedResult('p3'),
      toolLine('t1', 'TodoWrite', { todos: [] }),
      failedResult('t1'),
      toolLine('w1', WRAP, { recap: 'Done.' }),
      failedResult('w1'),
      toolLine('p4', PLAN, { done: [1], start: 2 }),
      okResult('p4'),
    ]
    expect((await readClaudeRecord(write(record.join('\n'))))!.tasks).toEqual([
      { text: 'Step 1', status: 'completed' },
      { text: 'Step 2', status: 'in_progress' },
      { text: 'Step 3', status: 'pending' },
    ])
  })

  it('a whole list folded before the window whose failure only the window records leaves the list before it', async () => {
    // A long failed result, placed so the live window starts inside it: the plan line folds, its failure does not.
    const failure = line({
      sessionId: SESSION,
      isSidechain: false,
      type: 'user',
      uuid: 'r-p2',
      message: { role: 'user', content: [{ type: 'tool_result', content: 'x'.repeat(128 * 1024), is_error: true, tool_use_id: 'toolu_p2' }] },
    })
    const before = [toolLine('p1', PLAN, plan('in_progress', 'pending')), ...fillerBytes(THREAD_TAIL_BYTES * 1.5), toolLine('p2', PLAN, plan('pending'))]
    const after = fillerBytes(THREAD_TAIL_BYTES - 64 * 1024)
    const content = [...before, failure, ...after].join('\n') + '\n'
    const failureStart = Buffer.byteLength(before.join('\n') + '\n')
    const windowEdge = Buffer.byteLength(content) - THREAD_TAIL_BYTES
    expect(windowEdge > failureStart && windowEdge < failureStart + Buffer.byteLength(failure)).toBe(true)
    expect((await readClaudeRecord(write(content)))!.tasks).toEqual([
      { text: 'Step 1', status: 'in_progress' },
      { text: 'Step 2', status: 'pending' },
    ])
  })

  it('a failed whole list before the tail window is passed over for the one before it', async () => {
    const record = [
      toolLine('p1', PLAN, plan('in_progress', 'pending')),
      ...fillerBytes(THREAD_TAIL_BYTES * 0.5),
      toolLine('p2', PLAN, plan('pending')),
      failedResult('p2'),
      ...fillerBytes(THREAD_TAIL_BYTES * 2.5),
    ]
    expect((await readClaudeRecord(write(record.join('\n') + '\n')))!.tasks).toEqual([
      { text: 'Step 1', status: 'in_progress' },
      { text: 'Step 2', status: 'pending' },
    ])
  })
})

describe('a task list made before the live window', () => {
  const steps3 = plan('in_progress', 'pending', 'pending')

  it('is folded and replayed forward through the window\'s step changes', async () => {
    const record = [toolLine('p1', PLAN, steps3), toolLine('p2', PLAN, { advance: true }), ...fillerBytes(THREAD_TAIL_BYTES * 2.5), toolLine('p3', PLAN, { done: [2], start: 3 })]
    const read = await readClaudeRecord(write(record.join('\n') + '\n'))
    expect(read!.tasks).toEqual([
      { text: 'Step 1', status: 'completed' },
      { text: 'Step 2', status: 'completed' },
      { text: 'Step 3', status: 'in_progress' },
    ])
  })

  it('is found with no task-list call in the window at all', async () => {
    const record = [toolLine('p1', PLAN, steps3), ...fillerBytes(THREAD_TAIL_BYTES * 2.5)]
    expect((await readClaudeRecord(write(record.join('\n') + '\n')))!.tasks).toEqual([
      { text: 'Step 1', status: 'in_progress' },
      { text: 'Step 2', status: 'pending' },
      { text: 'Step 3', status: 'pending' },
    ])
  })

  it('a long plan line folded before the window is read whole', async () => {
    const long = plan('pending', 'pending')
    long.items[0]!.content = 'Long step '.padEnd(1024 * 1024, 'y')
    const record = [...fillerBytes(THREAD_TAIL_BYTES * 1.5), toolLine('p1', PLAN, long), ...fillerBytes(THREAD_TAIL_BYTES * 1.75)]
    const tasks = (await readClaudeRecord(write(record.join('\n') + '\n')))!.tasks
    expect(tasks).toHaveLength(2)
    expect(tasks![0]!.text.startsWith('Long step')).toBe(true)
    expect(tasks![1]).toEqual({ text: 'Step 2', status: 'pending' })
  })

  it('is found however far back it was made, and a newer whole list wins over older ones', async () => {
    const far = [toolLine('p1', PLAN, steps3), ...fillerBytes(THREAD_TAIL_BYTES * 9)]
    expect((await readClaudeRecord(write(far.join('\n') + '\n')))!.tasks).toEqual([
      { text: 'Step 1', status: 'in_progress' },
      { text: 'Step 2', status: 'pending' },
      { text: 'Step 3', status: 'pending' },
    ])
    const newer = [toolLine('p1', PLAN, steps3), ...fillerBytes(THREAD_TAIL_BYTES * 1.5), toolLine('p9', PLAN, plan('completed'))]
    expect((await readClaudeRecord(write(newer.join('\n') + '\n', 'newer.jsonl')))!.tasks).toEqual([{ text: 'Step 1', status: 'completed' }])
  })

  it('a record with no list is read again correctly as it grows: a list made later shows', async () => {
    const path = write(fillerBytes(THREAD_TAIL_BYTES * 3).join('\n') + '\n')
    expect((await readClaudeRecord(path))!.tasks).toBeNull()
    appendFileSync(path, [toolLine('p1', PLAN, steps3), ...fillerBytes(THREAD_TAIL_BYTES * 1.5)].join('\n') + '\n')
    expect((await readClaudeRecord(path))!.tasks).toHaveLength(3)
  })
})

describe('a task list folded before the live window, across re-reads', () => {
  const steps2 = plan('in_progress', 'pending')

  it('is kept as the record grows: what was folded is not read again', async () => {
    const planLine = toolLine('p1', PLAN, steps2)
    const path = write([planLine, ...fillerBytes(THREAD_TAIL_BYTES * 2.5)].join('\n') + '\n')
    expect((await readClaudeRecord(path))!.tasks).toHaveLength(2)
    // Blank the folded plan line in place (same bytes): only a re-read of what was folded would notice.
    const content = readFileSync(path, 'utf8')
    writeFileSync(path, ' '.repeat(Buffer.byteLength(planLine)) + content.slice(planLine.length))
    appendFileSync(path, [...fillerBytes(THREAD_TAIL_BYTES * 0.5), toolLine('p2', PLAN, { advance: true })].join('\n') + '\n')
    expect((await readClaudeRecord(path))!.tasks).toEqual([
      { text: 'Step 1', status: 'completed' },
      { text: 'Step 2', status: 'in_progress' },
    ])
  })

  it('forgets what it found once the record is gone', async () => {
    const path = write([toolLine('p1', PLAN, steps2), ...fillerBytes(THREAD_TAIL_BYTES * 2.5)].join('\n') + '\n')
    expect((await readClaudeRecord(path))!.tasks).toHaveLength(2)
    rmSync(path)
    expect(await readClaudeRecord(path)).toBeNull()
    writeFileSync(path, fillerBytes(THREAD_TAIL_BYTES * 2.5).join('\n') + '\n')
    expect((await readClaudeRecord(path))!.tasks).toBeNull()
  })
})

describe('claudeTranscriptPath', () => {
  it('finds the transcript under any project folder by session id', async () => {
    mkdirSync(join(root, '-Users-placeholder-fixture'))
    const path = join(root, '-Users-placeholder-fixture', `${SESSION}.jsonl`)
    writeFileSync(path, FIXTURE)
    expect(await claudeTranscriptPath(SESSION, { CLAUDE_COWORK_SESSIONS_DIR: '/nonexistent/orbit-test-cowork', CLAUDE_PROJECTS_DIR: root })).toBe(path)
  })

  it('remembers a found transcript, and looks again once it is gone', async () => {
    mkdirSync(join(root, 'a'))
    mkdirSync(join(root, 'b'))
    const first = join(root, 'a', `${SESSION}.jsonl`)
    writeFileSync(first, FIXTURE)
    expect(await claudeTranscriptPath(SESSION, { CLAUDE_COWORK_SESSIONS_DIR: '/nonexistent/orbit-test-cowork', CLAUDE_PROJECTS_DIR: root })).toBe(first)
    rmSync(first)
    const moved = join(root, 'b', `${SESSION}.jsonl`)
    writeFileSync(moved, FIXTURE)
    expect(await claudeTranscriptPath(SESSION, { CLAUDE_COWORK_SESSIONS_DIR: '/nonexistent/orbit-test-cowork', CLAUDE_PROJECTS_DIR: root })).toBe(moved)
  })

  it('is null for an unknown session or an id with a path character in it', async () => {
    expect(await claudeTranscriptPath(SESSION, { CLAUDE_COWORK_SESSIONS_DIR: '/nonexistent/orbit-test-cowork', CLAUDE_PROJECTS_DIR: root })).toBeNull()
    expect(await claudeTranscriptPath('../escape', { CLAUDE_COWORK_SESSIONS_DIR: '/nonexistent/orbit-test-cowork', CLAUDE_PROJECTS_DIR: root })).toBeNull()
    expect(await claudeTranscriptPath(SESSION, { CLAUDE_COWORK_SESSIONS_DIR: '/nonexistent/orbit-test-cowork', CLAUDE_PROJECTS_DIR: join(root, 'none') })).toBeNull()
  })

  it("finds a Cowork session's transcript in its session folder by the last read of Cowork's records, and none once it is gone", async () => {
    const cowork = join(root, 'cowork')
    const env = { CLAUDE_COWORK_SESSIONS_DIR: cowork, CLAUDE_PROJECTS_DIR: join(root, 'projects') }
    mkdirSync(join(cowork, 'acct', 'org'), { recursive: true })
    writeFileSync(join(cowork, 'acct', 'org', 'local_cw.json'), JSON.stringify({ sessionId: 'local_cw', cliSessionId: SESSION, title: 'Placeholder' }))
    // The first lookup in this process reads the records: this one has no transcript yet.
    expect(await claudeTranscriptPath(SESSION, env)).toBeNull()
    const dir = join(cowork, 'acct', 'org', 'local_cw', '.claude', 'projects', '-sessions-placeholder-vm')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, `${SESSION}.jsonl`)
    writeFileSync(path, FIXTURE)
    // A miss reads nothing again: the transcript written since is found once a read (the watcher's scan) finds it.
    expect(await claudeTranscriptPath(SESSION, env)).toBeNull()
    await readCoworkRecords(env)
    expect(await claudeTranscriptPath(SESSION, env)).toBe(path)
    rmSync(path)
    expect(await claudeTranscriptPath(SESSION, env)).toBeNull()
  })

  it('reads the records once for any number of lookups of a session the last read did not find', async () => {
    const cowork = join(root, 'cowork')
    const env = { CLAUDE_COWORK_SESSIONS_DIR: cowork, CLAUDE_PROJECTS_DIR: join(root, 'projects') }
    mkdirSync(join(cowork, 'acct', 'org'), { recursive: true })
    expect(await claudeTranscriptPath(SESSION, env)).toBeNull()
    // Its record and transcript, written after that read: a lookup that read the records again would find them.
    const dir = join(cowork, 'acct', 'org', 'local_cw', '.claude', 'projects', '-sessions-placeholder-vm')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${SESSION}.jsonl`), FIXTURE)
    writeFileSync(join(cowork, 'acct', 'org', 'local_cw.json'), JSON.stringify({ sessionId: 'local_cw', cliSessionId: SESSION, title: 'Placeholder' }))
    expect(await claudeTranscriptPath(SESSION, env)).toBeNull()
    expect(await claudeTranscriptPath(SESSION, env)).toBeNull()
  })
})

describe('the next-step question a desktop wrap-up asks', () => {
  const ASK = { recap: 'Slides 2 and 3 use the 46-week basis.', ask: 'Update the artifact too?', actions: [{ label: 'Yes, update it' }, { label: 'No, Google only' }] }
  const closing = line({
    sessionId: SESSION,
    type: 'assistant',
    uuid: 'a-close',
    timestamp: '2026-11-30T10:00:31.000Z',
    message: { id: 'msg_close', role: 'assistant', content: [{ type: 'text', text: 'Done. Update the artifact too?' }] },
  })
  const result = (uuid: string, extra: object = {}): string =>
    line({
      sessionId: SESSION,
      type: 'user',
      uuid: `r-${uuid}`,
      message: { role: 'user', content: [{ type: 'tool_result', content: 'Shown in the next-step box.', tool_use_id: `toolu_${uuid}`, ...extra }] },
    })
  const typed = (text: string): string => line({ sessionId: SESSION, type: 'user', uuid: `u-${text}`, message: { role: 'user', content: text } })
  const askOf = async (lines: string[]) => (await readClaudeThread(write(lines.join('\n') + '\n')))!.ask

  it('is the question and its answers, in order, once the turn ends on it', async () => {
    expect(await askOf([typed('Switch to 46 weeks'), toolLine('w1', WRAP, ASK), result('w1'), closing])).toEqual({
      id: 'toolu_w1',
      text: 'Update the artifact too?',
      actions: ['Yes, update it', 'No, Google only'],
    })
  })

  it('keeps a question with no answers to pick, and drops blank or malformed answers', async () => {
    expect(await askOf([toolLine('w1', WRAP, { ask: '  Which deck?  ' }), result('w1')])).toEqual({ id: 'toolu_w1', text: 'Which deck?', actions: [] })
    const odd = { ask: 'Ship it?', actions: [{ label: '  ' }, 'Yes', { label: 7 }, { label: ' Ship ' }] }
    expect(await askOf([toolLine('w1', WRAP, odd), result('w1')])).toEqual({ id: 'toolu_w1', text: 'Ship it?', actions: ['Ship'] })
  })

  it('is absent when the wrap-up asks nothing, or only a blank question', async () => {
    expect(await askOf([toolLine('w1', WRAP, { recap: 'Done.' }), result('w1'), closing])).toBeUndefined()
    expect(await askOf([toolLine('w1', WRAP, { recap: 'Done.', ask: '   ' }), result('w1')])).toBeUndefined()
  })

  it('goes once Chad replies, in the app or by picking an answer there', async () => {
    expect(await askOf([toolLine('w1', WRAP, ASK), result('w1'), closing, typed('Yes, update it')])).toBeUndefined()
  })

  it("goes once Orbit's reply reaches the session", async () => {
    trustOrbitPosters([orbitPoster(4242, ['Yes, update it'])])
    try {
      const at = new Date().toISOString()
      const reply = peerLine('Yes, update it', { pid: 4242, uuid: 'p-1', timestamp: at })
      expect(await askOf([toolLine('w1', WRAP, ASK), result('w1'), closing, reply])).toBeUndefined()
    } finally {
      forgetOrbitPosters()
    }
  })

  it("goes once another session's message reaches it, or one of Orbit's it can no longer tell is Orbit's", async () => {
    const at = new Date().toISOString()
    const peer = peerLine('Please also fix slide 3', { from: 'local_placeholder', pid: 777, uuid: 'p-1', timestamp: at })
    expect(await askOf([toolLine('w1', WRAP, ASK), result('w1'), closing, peer])).toBeUndefined()
    const untrusted = peerLine('Yes, update it', { pid: 4242, uuid: 'p-2', timestamp: at })
    expect(await askOf([toolLine('w1', WRAP, ASK), result('w1'), closing, untrusted])).toBeUndefined()
  })

  it('goes once anything but a tool result starts a turn, shown as a message or not: a task notification, a bare command', async () => {
    const notice = line({ sessionId: SESSION, type: 'user', uuid: 'u-n', isMeta: true, message: { role: 'user', content: '<task-notification>Job done</task-notification>' } })
    expect(await askOf([toolLine('w1', WRAP, ASK), result('w1'), closing, notice])).toBeUndefined()
    const command = line({ sessionId: SESSION, type: 'user', uuid: 'u-c', message: { role: 'user', content: '<command-name>/compact</command-name>' } })
    expect(await askOf([toolLine('w1', WRAP, ASK), result('w1'), closing, command])).toBeUndefined()
  })

  it('goes once a rename turn Orbit posted runs, though the thread hides it', async () => {
    const request = renameRequestText('Slides for Greg')
    trustOrbitPosters([orbitPoster(4242, [request])])
    try {
      const rename = peerLine(request, { pid: 4242, uuid: 'p-r', timestamp: new Date().toISOString() })
      const thread = await readClaudeThread(write([toolLine('w1', WRAP, ASK), result('w1'), closing, rename].join('\n') + '\n'))
      // Hidden: the thread ends on the closing message, and the question is gone with it.
      expect(thread!.items.at(-1)).toMatchObject({ kind: 'assistant', id: 'a-close' })
      expect(thread!.ask).toBeUndefined()
    } finally {
      forgetOrbitPosters()
    }
  })

  it('goes when more work follows it, and a later wrap-up asks again', async () => {
    const more = [toolLine('w1', WRAP, ASK), result('w1'), closing, toolLine('b1', 'Bash', { command: 'ls' })]
    expect(await askOf(more)).toBeUndefined()
    const again = toolLine('w2', WRAP, { ask: 'Publish now?', actions: [{ label: 'Publish' }] })
    expect(await askOf([...more, again])).toEqual({ id: 'toolu_w2', text: 'Publish now?', actions: ['Publish'] })
  })

  it('is absent when the wrap-up call failed, so the app showed no box', async () => {
    expect(await askOf([toolLine('w1', WRAP, ASK), result('w1', { is_error: true })])).toBeUndefined()
  })

  it("ignores a sub-agent's wrap-up", async () => {
    expect(await askOf([toolLine('w1', WRAP, ASK, { isSidechain: true })])).toBeUndefined()
  })
})
