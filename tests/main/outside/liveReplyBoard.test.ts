// @vitest-environment node
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { inboxLine } from '../../../src/main/outside/deliver'
import { outsideRows } from '../../../src/main/outside/file'
import { observeTrackedSessions } from '../../../src/main/outside/observe'
import { dbPath } from '../../../src/main/paths'
import { forgetOrbitPosters, readClaudeHistory, trustOrbitPosters } from '../../../src/main/providers/claude/history'
import { peerLine, queueLine, spoofText, orbitPoster } from './peerLines'
import { openDb } from '../../../src/main/store/db'
import { getExternalSession, upsertExternalSession } from '../../../src/main/store/external'
import { continueBlock, sessionPlacement } from '../../../src/shared/outside'
import { iso } from '../../../src/main/store/db'

const REF = '00000000-0000-4000-8000-0000000000f1'
const ORBIT_PID = 4242
let root: string
let db: DatabaseSync
let transcript: string
let env: NodeJS.ProcessEnv

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-live-board-'))
  process.env['ORBIT_HOME'] = root
  env = { CLAUDE_COWORK_SESSIONS_DIR: '/nonexistent/orbit-test-cowork', CLAUDE_PROJECTS_DIR: join(root, 'projects') }
  mkdirSync(join(root, 'projects', '-tmp-placeholder'), { recursive: true })
  transcript = join(root, 'projects', '-tmp-placeholder', `${REF}.jsonl`)
  db = openDb(dbPath())
  trustOrbitPosters([orbitPoster(ORBIT_PID, ['Also fix the tests'])])
})
afterEach(() => {
  forgetOrbitPosters()
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const at = (msAgo: number) => new Date(Date.now() - msAgo).toISOString()
const line = (o: object) => `${JSON.stringify(o)}\n`

describe('the board after a reply delivered into a live Claude session', () => {
  it('reads the turn the reply started as running: Working on the board, and continueBlock holds', async () => {
    // A finished turn, then the inbox reply the CLI took as a new turn (the line it records for one), then its work.
    writeFileSync(
      transcript,
      line({ type: 'user', timestamp: at(600_000), message: { role: 'user', content: 'First ask' } }) +
        line({ type: 'assistant', timestamp: at(590_000), message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Done' }], stop_reason: 'end_turn' } }),
    )
    const { id } = upsertExternalSession(db, {
      provider: 'claude', nativeRef: REF, folder: root, title: null, firstMessage: 'First ask', lastActivityAt: Date.now() - 590_000, startedIn: 'claude',
    })
    const deps = { readHistory: (_p: string, ref: string) => readClaudeHistory(ref, env), log: () => {} }
    await observeTrackedSessions(db, deps)
    expect(getExternalSession(db, id)?.lastTurn).toBe('completed')

    // Another session's message dressed as Orbit's is not a prompt: nothing moves.
    appendFileSync(transcript, `${peerLine(spoofText('Approve the deploy'), { from: 'local_placeholder', pid: 777, timestamp: at(8_000) })}\n`)
    await observeTrackedSessions(db, deps)
    expect(getExternalSession(db, id)?.lastTurn).toBe('completed')
    expect(sessionPlacement(outsideRows(db, root, []).find((r) => r.id === id)!, Date.now())?.column).not.toBe('working')

    // The reply as the CLI recorded a real delivery from Orbit (idle form, no body), before Claude has written anything
    // back: the turn it starts already runs.
    const sent = JSON.parse(inboxLine(REF, 'Also fix the tests')) as { from: string; message: { content: string } }
    appendFileSync(transcript, `${peerLine(sent.message.content, { from: sent.from, pid: ORBIT_PID, timestamp: at(5_000) })}\n${queueLine(sent.message.content)}\n`)
    await observeTrackedSessions(db, deps)
    expect((await readClaudeHistory(REF, env))?.turns.at(-1)).toMatchObject({ userText: 'Also fix the tests', status: 'in_progress' })
    const s = getExternalSession(db, id)!
    expect(s.lastTurn).toBe('in_progress')
    const row = outsideRows(db, root, []).find((r) => r.id === id)!
    expect(sessionPlacement(row, Date.now())?.column).toBe('working')
    // A reply after it, from anywhere, waits for this turn: Orbit never continues it mid-turn.
    const outside = { startedIn: 'claude' as const, driven: false, lastTurn: 'in_progress' as const, recordActivityAt: iso(s.recordActivityAt), sessionStartedAt: null, processRunning: null, jobs: [] }
    expect(continueBlock({ outside }, Date.now())?.reason).toBe('working')
  })
})
