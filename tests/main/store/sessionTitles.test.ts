// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { macOSBlocks } from '../../../src/main/folderGrant'
import { looseRunRows, outsideRows } from '../../../src/main/outside/file'
import { dbPath } from '../../../src/main/paths'
import { sessionThread } from '../../../src/main/sessions'
import type { SessionsDeps } from '../../../src/main/sessions'
import { openDb } from '../../../src/main/store/db'
import { externalSessionOfRun, getExternalSession, listExternalSessions, markFiled, upsertExternalSession } from '../../../src/main/store/external'
import { createGoal } from '../../../src/main/store/goals'
import { createStepAndRun, fileLooseRun, getRun, listForGoal, setGeneratedTitle } from '../../../src/main/store/runs'
import { observeAppTitle, observeAppTitles, queued, renameInOrbit, setSync, tellTitleChanges, titleChangeEvents, titleOf } from '../../../src/main/store/sessionTitles'
import { createTodo, listTodos } from '../../../src/main/store/todos'
import { runDisplayTitle } from '../../../src/shared/runs'
import type { ChangeEvent, Provider } from '../../../src/shared/types'
import { REAL_SOURCES } from '../outside/fakeSources'

const HOME = '/Users/placeholder'
const SOURCES = Object.values(REAL_SOURCES)
const REF = 'fa241ef6-2160-48a7-a2ce-1a67b912eb4a'
const OTHER = '019a7c3e-55d1-7f20-b8e4-3c6a91d0e2f7'

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-titles-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const row = (provider: Provider = 'claude', ref = REF) => titleOf(db, provider, ref)

const listOutside = (provider: Provider = 'claude', nativeRef = REF, title: string | null = 'Listed title') =>
  upsertExternalSession(db, { provider, nativeRef, folder: `${HOME}/work/vale`, title, firstMessage: 'Placeholder first ask', lastActivityAt: 1_000 }).id

const looseRun = (provider: Provider = 'claude', nativeRef: string | null = REF, instruction = 'Placeholder loose ask') =>
  createStepAndRun(db, {
    goalId: null,
    instruction,
    action: null,
    provider,
    model: 'placeholder-model',
    effort: null,
    permissionProfile: 'auto',
    folder: `${HOME}/work/vale`,
    nativeRef,
  })

describe('renaming in Orbit', () => {
  it('stores the trimmed name with no app title and nothing pending', () => {
    expect(renameInOrbit(db, 'claude', REF, '  Vale release notes  ')).toBe(true)
    expect(row()).toMatchObject({ title: 'Vale release notes', appTitle: null, sync: null })
    expect(titleOf(db, 'claude', REF)).toMatchObject({ provider: 'claude', nativeRef: REF, title: 'Vale release notes', appTitle: null, sync: null })
  })

  it('refuses an empty name and one over 200 characters, counting code points', () => {
    expect(() => renameInOrbit(db, 'claude', REF, '   ')).toThrow('A session name cannot be empty')
    expect(() => renameInOrbit(db, 'claude', REF, 'x'.repeat(201))).toThrow('A session name is at most 200 characters')
    expect(row()).toBeNull()
    // 200 emoji are 400 UTF-16 units but 200 characters.
    expect(renameInOrbit(db, 'claude', REF, '🚀'.repeat(200))).toBe(true)
    expect(row()!.title).toBe('🚀'.repeat(200))
  })

  it('the name it already has is a no-op that touches nothing', () => {
    renameInOrbit(db, 'claude', REF, 'Vale release notes')
    db.prepare("UPDATE session_titles SET updated_at = 1, sync = 'failed', sync_error = 'Placeholder reason'").run()
    expect(renameInOrbit(db, 'claude', REF, ' Vale release notes ')).toBe(false)
    expect(row()).toMatchObject({ title: 'Vale release notes', sync: { state: 'failed', error: 'Placeholder reason' }, updatedAt: 1 })
  })

  it('a new name replaces the old one and supersedes what its push left in sync, keeping the app title', () => {
    observeAppTitle(db, 'claude', REF, 'App title', true)
    setSync(db, 'claude', REF, 'failed', 'Claude did not confirm the rename')
    expect(renameInOrbit(db, 'claude', REF, 'Second name')).toBe(true)
    expect(row()).toMatchObject({ title: 'Second name', appTitle: 'App title', sync: null })
  })

  it('the same ref under another provider is another session', () => {
    renameInOrbit(db, 'claude', REF, 'Claude name')
    renameInOrbit(db, 'codex', REF, 'Codex name')
    expect(titleOf(db, 'claude', REF)!.title).toBe('Claude name')
    expect(titleOf(db, 'codex', REF)!.title).toBe('Codex name')
  })
})

describe('an app title seen', () => {
  it('with no row, names a session Orbit lists after the app, and ignores one it does not list', () => {
    expect(observeAppTitle(db, 'claude', REF, 'Unlisted title', false)).toBe('none')
    expect(row()).toBeNull()
    expect(observeAppTitle(db, 'claude', REF, 'App title', true)).toBe('changed')
    expect(row()).toMatchObject({ title: 'App title', appTitle: 'App title', sync: null })
  })

  it('the title the app already showed changes nothing', () => {
    observeAppTitle(db, 'claude', REF, 'App title', true)
    db.prepare('UPDATE session_titles SET updated_at = 1').run()
    expect(observeAppTitle(db, 'claude', REF, 'App title', true)).toBe('none')
    expect(row()!.updatedAt).toBe(1)
  })

  it('a blank app title is no name', () => {
    expect(observeAppTitle(db, 'claude', REF, '   ', true)).toBe('none')
    expect(row()).toBeNull()
  })

  it('with nothing pending, a new app title is the app renaming it: Orbit shows it, over an earlier Orbit rename too', () => {
    observeAppTitle(db, 'claude', REF, 'App title', true)
    expect(observeAppTitle(db, 'claude', REF, 'Renamed in the app', true)).toBe('changed')
    expect(row()).toMatchObject({ title: 'Renamed in the app', appTitle: 'Renamed in the app', sync: null })

    renameInOrbit(db, 'claude', REF, 'Orbit-only name')
    expect(observeAppTitle(db, 'claude', REF, 'Renamed in the app again', true)).toBe('changed')
    expect(row()).toMatchObject({ title: 'Renamed in the app again', appTitle: 'Renamed in the app again' })
  })

  it('with nothing pending, a new app title equal to the name Orbit shows records it and changes nothing shown', () => {
    renameInOrbit(db, 'claude', REF, 'Same name')
    expect(observeAppTitle(db, 'claude', REF, 'Same name', true)).toBe('none')
    expect(row()).toMatchObject({ title: 'Same name', appTitle: 'Same name', sync: null })
  })

  it.each(['queued', 'sending'] as const)('with a rename %s, the app showing that name is the push landing: sync clears', (state) => {
    observeAppTitle(db, 'claude', REF, 'App title', true)
    renameInOrbit(db, 'claude', REF, 'Orbit name')
    setSync(db, 'claude', REF, state)
    expect(observeAppTitle(db, 'claude', REF, 'Orbit name', true)).toBe('landed')
    expect(row()).toMatchObject({ title: 'Orbit name', appTitle: 'Orbit name', sync: null })
    expect(queued(db, 'claude')).toEqual([])
  })

  it.each(['queued', 'sending'] as const)('with a rename %s, the app showing another new name wins and the pending push is dropped', (state) => {
    observeAppTitle(db, 'claude', REF, 'App title', true)
    renameInOrbit(db, 'claude', REF, 'Orbit name')
    setSync(db, 'claude', REF, state)
    expect(observeAppTitle(db, 'claude', REF, 'Newer app name', true)).toBe('changed')
    expect(row()).toMatchObject({ title: 'Newer app name', appTitle: 'Newer app name', sync: null })
    expect(queued(db, 'claude')).toEqual([])
  })

  it('with a rename pending, the app still showing its old title leaves the rename pending', () => {
    observeAppTitle(db, 'claude', REF, 'App title', true)
    renameInOrbit(db, 'claude', REF, 'Orbit name')
    setSync(db, 'claude', REF, 'queued')
    expect(observeAppTitle(db, 'claude', REF, 'App title', true)).toBe('none')
    expect(row()).toMatchObject({ title: 'Orbit name', appTitle: 'App title', sync: { state: 'queued', error: null } })
  })

  it("the first app title read for a row an Orbit rename made is the app's baseline, not a rename: the name and its push stand", () => {
    for (const sync of ['queued', 'sending', null] as const) {
      const ref = `${REF}-${sync ?? 'none'}`
      renameInOrbit(db, 'claude', ref, 'Vale release notes')
      if (sync) setSync(db, 'claude', ref, sync)
      expect(observeAppTitle(db, 'claude', ref, 'Old desktop title', true)).toBe('none')
      expect(titleOf(db, 'claude', ref)).toMatchObject({ title: 'Vale release notes', appTitle: 'Old desktop title', sync: sync && { state: sync, error: null } })
      // Measured from that baseline, the app then showing the Orbit name is the push landing (or, with nothing pending, nothing new).
      expect(observeAppTitle(db, 'claude', ref, 'Vale release notes', true)).toBe(sync ? 'landed' : 'none')
      expect(titleOf(db, 'claude', ref)).toMatchObject({ title: 'Vale release notes', appTitle: 'Vale release notes', sync: null })
    }
  })

  it('a failed push that later shows in the app lands; a different app name after a failure wins', () => {
    observeAppTitle(db, 'claude', REF, 'App title', true)
    renameInOrbit(db, 'claude', REF, 'Orbit name')
    setSync(db, 'claude', REF, 'failed', 'Claude did not confirm the rename')
    expect(observeAppTitle(db, 'claude', REF, 'Orbit name', true)).toBe('landed')
    expect(row()).toMatchObject({ title: 'Orbit name', sync: null })

    renameInOrbit(db, 'claude', REF, 'Another Orbit name')
    setSync(db, 'claude', REF, 'failed', 'Claude did not confirm the rename')
    expect(observeAppTitle(db, 'claude', REF, 'Chosen in the app', true)).toBe('changed')
    expect(row()).toMatchObject({ title: 'Chosen in the app', appTitle: 'Chosen in the app', sync: null })
  })
})

describe('sync and lookups', () => {
  it('setSync records the state and why it failed; clearing drops the reason; no row, no write', () => {
    renameInOrbit(db, 'claude', REF, 'Orbit name')
    setSync(db, 'claude', REF, 'failed', 'Claude did not confirm the rename')
    expect(row()!.sync).toEqual({ state: 'failed', error: 'Claude did not confirm the rename' })
    setSync(db, 'claude', REF, 'sending')
    expect(row()!.sync).toEqual({ state: 'sending', error: null })
    setSync(db, 'claude', REF, null, 'ignored')
    expect(row()).toMatchObject({ sync: null })
    // The cleared reason is gone, not hidden: the next state carries none.
    setSync(db, 'claude', REF, 'queued')
    expect(row()!.sync).toEqual({ state: 'queued', error: null })
    setSync(db, 'codex', OTHER, 'queued')
    expect(row('codex', OTHER)).toBeNull()
  })

  it('titleOf is null for a session with no name of its own', () => {
    expect(titleOf(db, 'claude', REF)).toBeNull()
  })

  it('an outside session read by id, by run or in a list carries its own name and sync, matched by provider and ref', () => {
    const named = listOutside('claude', REF)
    const unnamed = listOutside('codex', REF)
    const filed = looseRun('codex', OTHER)
    const filedRow = listOutside('codex', OTHER)
    markFiled(db, filedRow, filed.id)
    renameInOrbit(db, 'claude', REF, 'Claude name')
    setSync(db, 'claude', REF, 'failed', 'Placeholder reason')
    renameInOrbit(db, 'codex', OTHER, 'Codex name')
    expect(getExternalSession(db, named)).toMatchObject({ title: 'Listed title', sessionTitle: 'Claude name', sessionSync: { state: 'failed', error: 'Placeholder reason' } })
    expect(getExternalSession(db, unnamed)).toMatchObject({ sessionTitle: null, sessionSync: null })
    expect(externalSessionOfRun(db, filed.id)).toMatchObject({ id: filedRow, sessionTitle: 'Codex name', sessionSync: null })
    expect(Object.fromEntries(listExternalSessions(db, 'new').map((s) => [s.id, s.sessionTitle]))).toEqual({ [named]: 'Claude name', [unnamed]: null })
  })

  it('queued lists only the provider queued renames, oldest first', () => {
    renameInOrbit(db, 'claude', REF, 'First')
    renameInOrbit(db, 'claude', OTHER, 'Second')
    renameInOrbit(db, 'codex', REF, 'Codex')
    setSync(db, 'claude', OTHER, 'queued')
    setSync(db, 'claude', REF, 'queued')
    setSync(db, 'codex', REF, 'queued')
    db.prepare("UPDATE session_titles SET updated_at = CASE native_ref WHEN ? THEN 2 ELSE 1 END WHERE provider = 'claude'").run(OTHER)
    expect(queued(db, 'claude').map((t) => [t.nativeRef, t.title])).toEqual([
      [REF, 'First'],
      [OTHER, 'Second'],
    ])
    setSync(db, 'claude', REF, 'sending')
    expect(queued(db, 'claude').map((t) => t.nativeRef)).toEqual([OTHER])
  })

  it('titleChangeEvents names every view and list the session shows in', () => {
    const outsideId = listOutside()
    const goal = createGoal(db, { title: 'Placeholder goal', icon: 'target', color: 'fg-data-blue' }).id
    const loose = looseRun()
    const filed = looseRun()
    fileLooseRun(db, filed.id, goal)
    expect(titleChangeEvents(db, 'claude', REF)).toEqual([
      { kind: 'thread', key: `outside:${outsideId}` },
      { kind: 'thread', key: `run:${loose.id}` },
      { kind: 'thread', key: `run:${filed.id}` },
      { kind: 'outside' },
      { kind: 'sessions' },
      { kind: 'goals', goalId: goal },
    ])
    createTodo(db, { text: 'Placeholder follow-up', by: 'for_you', origin: 'session', source: { provider: 'claude', nativeRef: REF } })
    expect(titleChangeEvents(db, 'claude', REF).at(-1)).toEqual({ kind: 'todos' })
  })

  it('tellTitleChanges sends each event once, however many of the sessions share it', () => {
    const a = listOutside('claude', REF)
    const b = listOutside('claude', OTHER)
    const sent: ChangeEvent[] = []
    tellTitleChanges(
      db,
      [
        { provider: 'claude', nativeRef: REF },
        { provider: 'claude', nativeRef: OTHER },
      ],
      (e) => sent.push(e),
    )
    expect(sent).toEqual([{ kind: 'thread', key: `outside:${a}` }, { kind: 'outside' }, { kind: 'sessions' }, { kind: 'thread', key: `outside:${b}` }])
  })

  it('observeAppTitles applies the one-session rules to many at once, returning only the sessions it named or landed', () => {
    const run = looseRun('claude', OTHER)
    listOutside('claude', REF)
    const unlisted = '6c1f0b2e-93d4-4a57-9e1c-0b5f7a2d8c31'
    renameInOrbit(db, 'claude', OTHER, 'Orbit name')
    setSync(db, 'claude', OTHER, 'sending')
    const changes = observeAppTitles(
      db,
      'claude',
      new Map([
        [REF, 'App title'],
        [OTHER, 'Orbit name'],
        [unlisted, 'Never listed'],
      ]),
    )
    expect(changes).toEqual([
      { provider: 'claude', nativeRef: REF, result: 'changed' },
      { provider: 'claude', nativeRef: OTHER, result: 'landed' },
    ])
    expect(row()).toMatchObject({ title: 'App title', appTitle: 'App title' })
    expect(row('claude', OTHER)).toMatchObject({ title: 'Orbit name', appTitle: 'Orbit name', sync: null })
    expect(row('claude', unlisted)).toBeNull()
    expect(getRun(db, run.id)!.sessionTitle).toBe('Orbit name')
    // The same names again change nothing and write nothing.
    db.prepare('UPDATE session_titles SET updated_at = 1').run()
    expect(observeAppTitles(db, 'claude', new Map([[REF, ' App title '], [OTHER, 'Orbit name']]))).toEqual([])
    expect(row()!.updatedAt).toBe(1)
    expect(observeAppTitles(db, 'claude', new Map())).toEqual([])
  })
})

describe('display precedence', () => {
  const deps = (): SessionsDeps => ({ db, supervisor: {} as SessionsDeps['supervisor'], sources: [], home: HOME, folderChecks: macOSBlocks(async () => {}) })

  it('an outside row and its thread show the session name, then the listed title, then the first message', async () => {
    const named = listOutside('claude', REF, 'Listed title')
    const untitled = listOutside('codex', OTHER, null)
    const titleIn = () => Object.fromEntries(outsideRows(db, HOME, SOURCES).map((r) => [r.id, [r.title, r.sync]]))
    expect(titleIn()).toEqual({ [named]: ['Listed title', null], [untitled]: [null, null] })
    expect((await sessionThread(deps(), { type: 'outside', id: untitled })).title).toBe('Placeholder first ask')

    renameInOrbit(db, 'claude', REF, 'Orbit name')
    setSync(db, 'claude', REF, 'queued')
    renameInOrbit(db, 'codex', OTHER, 'Codex name')
    expect(titleIn()).toEqual({ [named]: ['Orbit name', { state: 'queued', error: null }], [untitled]: ['Codex name', null] })
    expect(await sessionThread(deps(), { type: 'outside', id: named })).toMatchObject({
      title: 'Orbit name',
      sync: { state: 'queued', error: null },
      renamable: true,
    })
    // The listed title is still stored as the listing gave it.
    expect(getExternalSession(db, named)!.title).toBe('Listed title')
  })

  it('a goal-less run card and its thread show the session name, then the generated title, then the instruction', async () => {
    const run = looseRun('codex', OTHER, 'Add a dark mode toggle to the docs site')
    const card = () => looseRunRows(db, HOME, SOURCES).find((r) => r.id === run.id)!
    expect(card().title).toBe('Add a dark mode toggle to the docs site')
    setGeneratedTitle(db, run.id, 'Docs dark mode')
    expect(card()).toMatchObject({ title: 'Docs dark mode', sync: null })
    expect((await sessionThread(deps(), { type: 'run', id: run.id })).title).toBe('Docs dark mode')

    renameInOrbit(db, 'codex', OTHER, 'Docs theme switch')
    setSync(db, 'codex', OTHER, 'failed', 'Placeholder reason')
    expect(card()).toMatchObject({ title: 'Docs theme switch', sync: { state: 'failed', error: 'Placeholder reason' } })
    expect(await sessionThread(deps(), { type: 'run', id: run.id })).toMatchObject({
      title: 'Docs theme switch',
      sync: { state: 'failed', error: 'Placeholder reason' },
      renamable: true,
    })
  })

  it('a run that never started a provider session is not renamable', async () => {
    const run = looseRun('claude', null)
    expect((await sessionThread(deps(), { type: 'run', id: run.id })).renamable).toBe(false)
  })

  it('a goal run carries the session name, which its display title puts first', () => {
    const goal = createGoal(db, { title: 'Placeholder goal', icon: 'target', color: 'fg-data-blue' }).id
    const run = looseRun('claude', REF, 'Summarize the redlines in the MSA')
    fileLooseRun(db, run.id, goal)
    setGeneratedTitle(db, run.id, 'MSA redline summary')
    expect(runDisplayTitle(getRun(db, run.id)!)).toBe('MSA redline summary')
    expect(getRun(db, run.id)).toMatchObject({ sessionTitle: null, sessionSync: null })

    renameInOrbit(db, 'claude', REF, 'Vendor MSA redlines')
    setSync(db, 'claude', REF, 'sending')
    const [listed] = listForGoal(db, goal)
    expect(listed).toMatchObject({ sessionTitle: 'Vendor MSA redlines', sessionSync: { state: 'sending', error: null }, generatedTitle: 'MSA redline summary' })
    expect(runDisplayTitle(listed!)).toBe('Vendor MSA redlines')
  })

  it('a follow-up names its source by the session name, then the listed title', () => {
    listOutside('claude', REF, 'Listed title')
    createTodo(db, { text: 'Placeholder follow-up', by: 'for_you', origin: 'session', source: { provider: 'claude', nativeRef: REF } })
    // An Orbit run has no outside row: before a name of its own its follow-ups had no source title.
    createTodo(db, { text: 'From an Orbit run', by: 'for_you', origin: 'session', source: { provider: 'codex', nativeRef: OTHER } })
    const sourceTitles = () => Object.fromEntries(listTodos(db, Date.now(), []).todos.map((t) => [t.text, t.source?.title]))
    expect(sourceTitles()).toEqual({ 'Placeholder follow-up': 'Listed title', 'From an Orbit run': null })

    renameInOrbit(db, 'claude', REF, 'Orbit name')
    renameInOrbit(db, 'codex', OTHER, 'Codex name')
    expect(sourceTitles()).toEqual({ 'Placeholder follow-up': 'Orbit name', 'From an Orbit run': 'Codex name' })
  })
})
