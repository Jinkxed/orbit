// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BACKGROUND_STALE_AFTER_MS } from '../../../src/shared/status'
import type { Found, LinearTicket } from '../../../src/shared/tickets'
import type { Provider } from '../../../src/shared/types'
import { dbPath } from '../../../src/main/paths'
import { migrate, openDb } from '../../../src/main/store/db'
import { markDismissed, upsertExternalSession } from '../../../src/main/store/external'
import { forgetScans, keepScans, scanCandidates, scansOf, setScan } from '../../../src/main/store/scans'
import { applyTicketStates, openTickets, recordTickets as storeTickets, ticketsBySession, ticketsForSession } from '../../../src/main/store/tickets'

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-tickets-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const ticket = (over: Partial<LinearTicket> = {}): LinearTicket => ({
  id: 'SAMPLE-7548',
  title: 'Harbor: make imports resumable',
  description: 'Save the last completed batch to resume an import',
  url: 'https://linear.app/example-workspace/issue/SAMPLE-7548/harbor-imports',
  status: 'Backlog',
  statusType: 'backlog',
  updatedAt: '2026-11-10T10:00:00.000Z',
  ...over,
})

/** Records tickets as result lines written at `at` showed them, read at `at` too. */
const found = (tickets: LinearTicket[], at: number): Found[] => tickets.map((ticket) => ({ ticket, at, createdAt: null }))
const recordTickets = (db: DatabaseSync, provider: Provider, ref: string, finds: { created: LinearTicket[]; seen: LinearTicket[] }, at: number) =>
  storeTickets(db, provider, ref, { created: found(finds.created, at), seen: found(finds.seen, at) }, at)

const PARENT = '00000003-0000-4000-8000-000000000001'
const FORK = '0b7c3d2e-1111-4a2b-9c3d-2e1f0a9b8c7d'

const stored = (id: string) =>
  db.prepare('SELECT title, url, status, status_type, updated_at, state_at, refreshed_at FROM linear_tickets WHERE id = ?').get(id) as
    | { title: string; url: string | null; status: string | null; status_type: string | null; updated_at: string | null; state_at: number | null; refreshed_at: number | null }
    | undefined

const openTicketIds = (db: DatabaseSync, limit: number) => openTickets(db, limit).map(({ id }) => id)

const BOTH = ['claude', 'codex'] as const
/** The candidates' clock: every activity in these tests is far within BACKGROUND_STALE_AFTER_MS of it unless set. */
const NOW = 10_000

it('attributes a state seen in another record and a refresh to the original ticket owner', () => {
  const initial = ticket()
  const at = Date.parse(initial.updatedAt!)
  recordTickets(db, 'claude', 'owner', { created: [initial], seen: [] }, at)
  const updated: { provider: Provider; nativeRef: string }[] = []
  const seen = ticket({ status: 'Open', updatedAt: new Date(at + 1).toISOString() })
  storeTickets(db, 'codex', 'reader', { created: [], seen: found([seen], at + 1) }, at + 1, updated)
  expect(updated.splice(0)).toEqual([{ provider: 'claude', nativeRef: 'owner' }])
  applyTicketStates(db, [initial.id], [{ id: seen.id, status: 'Done', statusType: 'completed' }], at + 2, updated)
  expect(updated).toEqual([{ provider: 'claude', nativeRef: 'owner' }])
})

describe('ticket store', () => {
  it('created links once, first session wins', () => {
    expect(recordTickets(db, 'claude', PARENT, { created: [ticket()], seen: [] }, 1_000)).toBe(true)
    // A fork's transcript repeats the parent's creation: the ticket stays the parent's.
    expect(recordTickets(db, 'claude', FORK, { created: [ticket()], seen: [] }, 2_000)).toBe(false)

    const bySession = ticketsBySession(db)
    expect([...bySession.keys()]).toEqual([`claude:${PARENT}`])
    expect(bySession.get(`claude:${PARENT}`)).toEqual([ticket()])
  })

  it.each(['elsewhere', 'example-workspace/../elsewhere'])('keeps a legacy badge when %s returns the same key', workspace => {
    const original = ticket()
    const foreign = ticket({ title: 'Different issue', url: 'https://linear.app/' + workspace + '/issue/SAMPLE-7548',
      updatedAt: '2026-11-15T10:00:00.000Z', status: 'Done', statusType: 'completed' })
    recordTickets(db, 'claude', PARENT, { created: [original], seen: [] }, 100)
    const uuid = crypto.randomUUID()
    const seen = [{ ticket: foreign, uuid, createdAt: null, at: 200 }]
    expect(storeTickets(db, 'codex', FORK, { created: [], seen }, 200)).toBe(false)
    expect(applyTicketStates(db, [original.id], [{ ...foreign, url: foreign.url!, uuid }], 300)).toBe(false)
    expect(ticketsForSession(db, 'claude', PARENT)).toEqual([original])
  })

  it.each([false, true])('requires a workspace before binding an unknown UUID to a legacy badge (move %s)', move => {
    const original = ticket()
    const uuid = crypto.randomUUID()
    const old = ticket({ id: 'OTHER-81', url: 'https://linear.app/elsewhere/issue/OTHER-81' })
    if (move) storeTickets(db, 'codex', FORK, { created: [{ ticket: old, uuid, at: 100, createdAt: null }], seen: [] }, 100)
    recordTickets(db, 'claude', PARENT, { created: [original], seen: [] }, 100)
    const foreign = ticket({ url: null, title: 'Other workspace', updatedAt: '2026-11-15T10:00:00.000Z' })
    expect(storeTickets(db, 'codex', FORK, { created: [], seen: [{ ticket: foreign, uuid, at: 200, createdAt: null }] }, 200)).toBe(false)
    expect(applyTicketStates(db, [original.id], [{ id: original.id, uuid, status: 'Done', statusType: 'completed' }], 300)).toBe(false)
    expect(ticketsForSession(db, 'claude', PARENT)).toEqual([original])
    if (move) expect(ticketsForSession(db, 'codex', FORK)).toEqual([old])

    const local = ticket({ title: 'Confirmed in this workspace', updatedAt: '2026-11-16T10:00:00.000Z' })
    expect(storeTickets(db, 'codex', FORK, { created: [], seen: [{ ticket: local, uuid: crypto.randomUUID(), at: 400, createdAt: null }] }, 400)).toBe(true)
    expect(ticketsForSession(db, 'claude', PARENT)).toEqual([local])
  })

  it.each([false, true])('does not merge unscoped legacy content onto a verified issue (legacy first %s)', first => {
    const uuid = crypto.randomUUID()
    const foreign = ticket({ url: null, title: 'Unrelated', status: 'Done', updatedAt: '2026-11-15T10:00:00.000Z' })
    const observe = () => recordTickets(db, 'claude', FORK, { created: [], seen: [foreign] }, 300)
    if (first) observe()
    storeTickets(db, 'codex', PARENT, { created: [{ ticket: ticket(), uuid, at: 100, createdAt: null }], seen: [] }, 100)
    if (!first) observe()
    expect(ticketsForSession(db, 'codex', PARENT)).toEqual([ticket()])
  })

  it.each([true, false])('a sparse verified lookup never supersedes a real title (creation first %s)', first => {
    const uuid = crypto.randomUUID()
    const full = ticket({ title: 'Renamed' })
    const sparse = ticket({ title: first ? full.id : 'Old title', status: 'Done', statusType: 'completed',
      updatedAt: '2026-11-15T10:00:00.000Z', description: 'Latest details', url: full.url + '-new' })
    const observe = () => storeTickets(db, 'codex', FORK, { created: [],
      seen: [{ ticket: full, uuid, at: 100, createdAt: null }] }, 100)
    if (!first) observe()
    const creation = { ticket: sparse, uuid, at: 200, createdAt: 50, fallbackTitle: true as const }
    storeTickets(db, 'codex', PARENT, { created: [creation], seen: [] }, 200)
    expect(ticketsForSession(db, 'codex', PARENT)[0]).toMatchObject({ title: first ? full.id : full.title, status: 'Done' })
    if (first) observe()
    expect(ticketsForSession(db, 'codex', PARENT)).toEqual([{ ...sparse, title: full.title }])
    const laterRename = { ...full, title: 'Renamed again', updatedAt: '2026-11-12T10:00:00.000Z' }
    recordTickets(db, 'codex', FORK, { created: [], seen: [laterRename] }, 300)
    expect(ticketsForSession(db, 'codex', PARENT)).toEqual([{ ...sparse, title: laterRename.title }])
  })

  it.each(['123', '132', '213', '231', '312', '321'])('keeps the latest observed fields in replay order %s', order => {
    const uuid = crypto.randomUUID()
    const initial = ticket()
    const edited = ticket({ title: 'New name', description: 'New details', updatedAt: '2026-11-12T10:00:00.000Z' })
    const link = ticket({ title: initial.id, description: null, url: initial.url + '-new', updatedAt: '2026-11-15T10:00:00.000Z' })
    for (const index of order) {
      const result = [initial, edited, link][Number(index) - 1]!
      const entry = { ticket: result, uuid, at: Date.parse(result.updatedAt!), createdAt: null }
      const finds = result === link ? { created: [{ ...entry, fallbackTitle: true as const }], seen: [] } : { created: [], seen: [entry] }
      storeTickets(db, 'codex', PARENT, finds, 200)
    }
    expect(ticketsForSession(db, 'codex', PARENT)).toEqual([{ ...link, title: edited.title, description: edited.description }])
  })

  it('preserves the field dates of a ticket saved before sparse lookups were supported', () => {
    recordTickets(db, 'codex', PARENT, { created: [ticket()], seen: [] }, 100)
    db.exec('ALTER TABLE linear_tickets DROP COLUMN title_updated_at; ALTER TABLE linear_tickets DROP COLUMN description_updated_at')
    migrate(db)
    const older = ticket({ title: 'Old name', description: 'Old details', updatedAt: '2026-11-09T10:00:00.000Z' })
    recordTickets(db, 'codex', FORK, { created: [], seen: [older] }, 200)
    expect(ticketsForSession(db, 'codex', PARENT)).toEqual([ticket()])
  })

  it.each([true, false])('binds a page to a confirmed write only by UUID (write first %s)', first => {
    const uuid = crypto.randomUUID()
    const bare = ticket({ url: null, updatedAt: null, status: null, statusType: null })
    const create = () => storeTickets(db, 'codex', PARENT, { created: [{ ticket: bare, uuid, at: 100, createdAt: 100 }], seen: [] }, 100)
    const page = ticket({ status: 'Done', statusType: 'completed' })
    const read = (ticket: LinearTicket, uuid?: string, onlyIfKnown?: true) =>
      storeTickets(db, 'codex', FORK, { created: [], seen: [{ ticket, uuid, at: 200, createdAt: null, onlyIfKnown }] }, 200)
    if (first) {
      read({ ...page, url: null, title: 'Unverified' })
      create()
      expect(read(page)).toBe(false)
      expect(read(page, crypto.randomUUID())).toBe(false)
      expect(ticketsForSession(db, 'codex', PARENT)).toEqual([bare])
      expect(read({ ...page, url: null }, uuid, true)).toBe(true)
      expect(ticketsForSession(db, 'codex', PARENT)).toEqual([{ ...page, url: null }])
    }
    read(page, uuid)
    if (!first) create()
    expect(ticketsForSession(db, 'codex', PARENT)).toEqual([page])
    expect(ticketsForSession(db, 'codex', FORK)).toEqual([])
  })

  it('retains a verified page read before its creation even if the page omitted the title', () => {
    const uuid = crypto.randomUUID()
    const page = ticket()
    const read = { ticket: { ...page, title: page.id }, uuid, at: 200, createdAt: null, fallbackTitle: true as const }
    storeTickets(db, 'codex', FORK, { created: [], seen: [read] }, 200)
    expect(ticketsBySession(db).size).toBe(0)
    const creation = { ticket: ticket({ url: null, updatedAt: null, status: null, statusType: null }), uuid, at: 100, createdAt: 100 }
    storeTickets(db, 'codex', PARENT, { created: [creation], seen: [] }, 300)
    expect(ticketsForSession(db, 'codex', PARENT)).toEqual([page])
  })

  it('uses an unscoped lookup only for a known issue with the same UUID and key', () => {
    const uuid = crypto.randomUUID()
    const done = ticket({ url: null, status: 'Done', statusType: 'completed', updatedAt: '2026-11-15T10:00:00.000Z' })
    const observe = (id: string) => storeTickets(db, 'codex', FORK, { created: [],
      seen: [{ ticket: done, uuid: id, onlyIfKnown: true, at: 200, createdAt: null }] }, 200)
    expect(observe(uuid)).toBe(false)
    expect(stored(done.id)).toBeUndefined()
    storeTickets(db, 'codex', PARENT, { created: [{ ticket: ticket(), uuid, at: 100, createdAt: null }], seen: [] }, 100)
    expect(observe(crypto.randomUUID())).toBe(false)
    expect(observe(uuid)).toBe(true)
    expect(ticketsForSession(db, 'codex', PARENT)).toEqual([{ ...done, url: ticket().url }])
  })

  it('rejects an unscoped refresh or move of a verified badge and accepts a matching UUID', () => {
    const uuid = crypto.randomUUID()
    const issue = ticket({ updatedAt: null })
    storeTickets(db, 'codex', PARENT, { created: [{ ticket: issue, uuid, at: 100, createdAt: null }], seen: [] }, 100)
    const done = { id: issue.id, status: 'Done', statusType: 'completed' as const }
    expect(applyTicketStates(db, [issue.id], [done], 200)).toBe(false)
    expect(applyTicketStates(db, [issue.id], [{ ...done, previousId: issue.id, id: 'NEW-8' }], 300)).toBe(false)
    expect(ticketsForSession(db, 'codex', PARENT)).toEqual([issue])
    expect(openTicketIds(db, 10)).toEqual([issue.id])
    expect(applyTicketStates(db, [issue.id], [{ ...done, uuid }], 400)).toBe(true)
    expect(openTicketIds(db, 10)).toEqual([])
  })

  it('links an older creation to a canonical issue already seen by UUID and fills its missing URL', () => {
    const uuid = '00000000-0000-4000-8000-000000000002'
    const old = ticket({ id: 'OLD-1', url: 'https://linear.app/fixture/issue/OLD-1/original', updatedAt: null })
    const current = ticket({ id: 'NEW-2', url: null, status: 'Doing', statusType: 'started', updatedAt: null })
    storeTickets(db, 'codex', FORK, { created: [], seen: [{ ticket: current, at: 200, createdAt: null, uuid }] }, 200)
    storeTickets(db, 'claude', PARENT, { created: [{ ticket: old, at: 100, createdAt: 100, uuid }], seen: [] }, 300)
    expect(ticketsForSession(db, 'claude', PARENT)).toEqual([{ ...current, url: 'https://linear.app/fixture/issue/NEW-2' }])
    expect(openTicketIds(db, 10)).toEqual(['NEW-2'])
  })

  it('moves a ticket on a newer transcript read with the same UUID before an older refresh returns', () => {
    const uuid = '00000000-0000-4000-8000-000000000003'
    const old = ticket({ id: 'OLD-1', url: 'https://linear.app/fixture/issue/OLD-1', updatedAt: null })
    const current = ticket({ id: 'NEW-2', url: null, status: 'Done', statusType: 'completed', updatedAt: null })
    const creation: Found = { ticket: old, at: 100, createdAt: 100, uuid }
    storeTickets(db, 'claude', PARENT, { created: [creation], seen: [] }, 100)
    const asked = openTicketIds(db, 10)
    storeTickets(db, 'codex', FORK, { created: [], seen: [{ ticket: current, at: 201, createdAt: null, uuid }] }, 201)
    expect(applyTicketStates(db, asked, [{ id: 'NEW-2', previousId: 'OLD-1', uuid, status: 'Doing', statusType: 'started' }], 200)).toBe(false)
    expect(ticketsForSession(db, 'claude', PARENT)).toEqual([{ ...current, url: 'https://linear.app/fixture/issue/NEW-2' }])
    storeTickets(db, 'codex', FORK, { created: [creation], seen: [] }, 250)
    expect(ticketsForSession(db, 'codex', FORK)).toEqual([])
    expect(openTicketIds(db, 10)).toEqual([])
  })

  it('keeps two creator links when the canonical row has a different known UUID', () => {
    const uuid = '00000000-0000-4000-8000-000000000004'
    const other = '00000000-0000-4000-8000-000000000005'
    const old = ticket({ id: 'OLD-1', url: 'https://linear.app/fixture/issue/OLD-1', updatedAt: null })
    const current = ticket({ id: 'NEW-2', url: 'https://linear.app/fixture/issue/NEW-2', updatedAt: null })
    storeTickets(db, 'claude', PARENT, { created: [{ ticket: old, at: 100, createdAt: 100, uuid }], seen: [] }, 100)
    storeTickets(db, 'codex', FORK, { created: [{ ticket: current, at: 200, createdAt: 200, uuid: other }], seen: [] }, 200)
    expect(applyTicketStates(db, ['OLD-1', 'NEW-2'], [
      { id: 'NEW-2', previousId: 'OLD-1', uuid, status: 'Done', statusType: 'completed' },
      { id: 'NEW-2', uuid, status: 'Done', statusType: 'completed' },
    ], 300)).toBe(false)
    expect(ticketsForSession(db, 'claude', PARENT)).toEqual([old])
    expect(ticketsForSession(db, 'codex', FORK)).toEqual([current])
  })

  it('keeps each session tickets in creation order', () => {
    recordTickets(db, 'codex', PARENT, { created: [ticket({ id: 'SAMPLE-9', url: 'https://linear.app/x/issue/SAMPLE-9' })], seen: [] }, 1_000)
    recordTickets(db, 'codex', PARENT, { created: [ticket({ id: 'SAMPLE-10', url: 'https://linear.app/x/issue/SAMPLE-10' })], seen: [] }, 1_000)
    recordTickets(db, 'codex', PARENT, { created: [ticket({ id: 'SAMPLE-2', url: 'https://linear.app/x/issue/SAMPLE-2' })], seen: [] }, 2_000)
    expect(ticketsBySession(db).get(`codex:${PARENT}`)?.map((t) => t.id)).toEqual(['SAMPLE-9', 'SAMPLE-10', 'SAMPLE-2'])
  })

  it('ticketsForSession lists one session created tickets in creation order, and nothing for another', () => {
    const t = (id: string) => ticket({ id, url: `https://linear.app/x/issue/${id}` })
    recordTickets(db, 'claude', PARENT, { created: [t('A-2'), t('A-1')], seen: [] }, 1_000)
    recordTickets(db, 'claude', FORK, { created: [t('A-3')], seen: [t('A-1')] }, 2_000)
    expect(ticketsForSession(db, 'claude', PARENT).map((x) => x.id)).toEqual(['A-2', 'A-1'])
    expect(ticketsForSession(db, 'claude', FORK).map((x) => x.id)).toEqual(['A-3'])
    expect(ticketsForSession(db, 'codex', PARENT)).toEqual([])
  })

  it('seen updates a stored ticket without linking it', () => {
    recordTickets(db, 'claude', PARENT, { created: [ticket()], seen: [] }, 1_000)
    const started = ticket({ status: 'In Progress', statusType: 'started', updatedAt: '2026-11-13T09:00:00.000Z' })

    expect(recordTickets(db, 'claude', FORK, { created: [], seen: [started] }, 2_000)).toBe(true)

    expect([...ticketsBySession(db).keys()]).toEqual([`claude:${PARENT}`])
    expect(ticketsBySession(db).get(`claude:${PARENT}`)).toEqual([started])
    // The same state again is no change.
    expect(recordTickets(db, 'claude', FORK, { created: [], seen: [started] }, 3_000)).toBe(false)
  })

  it('a ticket only seen is stored unlinked, and its newer state survives the creation read later', () => {
    // Session B read the ticket (get_issue: no url) after it moved on; A, which created it, is read after B.
    const seenLater = ticket({ url: null, status: 'In Progress', statusType: 'started', updatedAt: '2026-11-20T00:00:00.000Z' })
    expect(recordTickets(db, 'claude', FORK, { created: [], seen: [seenLater] }, 1_000)).toBe(true)
    expect(stored('SAMPLE-7548')).toMatchObject({ url: null, status: 'In Progress', status_type: 'started' })
    expect(ticketsBySession(db).size).toBe(0)
    expect(openTicketIds(db, 10)).toEqual([])

    expect(recordTickets(db, 'claude', PARENT, { created: [ticket()], seen: [] }, 2_000)).toBe(true)
    // Linked to its creator, the creation's url filling the gap, the newer state and content kept.
    expect(ticketsBySession(db).get(`claude:${PARENT}`)).toEqual([
      ticket({ status: 'In Progress', statusType: 'started', updatedAt: '2026-11-20T00:00:00.000Z' }),
    ])
  })

  it('older updatedAt never overwrites newer content or state', () => {
    const done = ticket({ status: 'Done', statusType: 'completed', updatedAt: '2026-11-20T00:00:00.000Z' })
    recordTickets(db, 'claude', PARENT, { created: [done], seen: [] }, 1_000)

    expect(recordTickets(db, 'claude', PARENT, { created: [], seen: [ticket({ title: 'Old title' })] }, 2_000)).toBe(false)
    expect(ticketsBySession(db).get(`claude:${PARENT}`)).toEqual([done])

    // Equal wins: a result at the same time may still carry the fuller fields.
    const sameTime = { ...done, title: 'Renamed' }
    expect(recordTickets(db, 'claude', PARENT, { created: [], seen: [sameTime] }, 3_000)).toBe(true)
    expect(ticketsBySession(db).get(`claude:${PARENT}`)?.[0]?.title).toBe('Renamed')
  })

  it('an undated result never displaces dated content, only fills what it lacks', () => {
    const dated = ticket({ title: 'New title', description: null, updatedAt: '2026-11-20T00:00:00.000Z' })
    recordTickets(db, 'claude', PARENT, { created: [dated], seen: [] }, 1_000)
    // An older list_issues read (no updatedAt) with the title from before the rename, and a description.
    recordTickets(db, 'claude', PARENT, { created: [], seen: [ticket({ title: 'Old title', description: 'Kept', updatedAt: null })] }, 2_000)
    expect(ticketsBySession(db).get(`claude:${PARENT}`)?.[0]).toMatchObject({ title: 'New title', description: 'Kept', updatedAt: '2026-11-20T00:00:00.000Z' })
  })

  it('a result without status or description keeps the ones stored', () => {
    recordTickets(db, 'claude', PARENT, { created: [ticket()], seen: [] }, 1_000)
    const bare = ticket({ status: null, statusType: null, description: null, updatedAt: '2026-11-14T00:00:00.000Z' })
    recordTickets(db, 'claude', PARENT, { created: [], seen: [bare] }, 2_000)
    expect(ticketsBySession(db).get(`claude:${PARENT}`)).toEqual([ticket({ updatedAt: '2026-11-14T00:00:00.000Z' })])
  })

  it('a new status named without a type clears the stored type; the same status keeps it', () => {
    recordTickets(db, 'claude', PARENT, { created: [ticket()], seen: [] }, 1_000)
    recordTickets(db, 'claude', PARENT, { created: [], seen: [ticket({ statusType: null, updatedAt: '2026-11-13T00:00:00.000Z' })] }, 2_000)
    expect(stored('SAMPLE-7548')).toMatchObject({ status: 'Backlog', status_type: 'backlog' })

    const named = ticket({ status: 'In Review', statusType: null, updatedAt: '2026-11-14T00:00:00.000Z' })
    expect(recordTickets(db, 'claude', PARENT, { created: [], seen: [named] }, 3_000)).toBe(true)
    expect(stored('SAMPLE-7548')).toMatchObject({ status: 'In Review', status_type: null })
  })

  it('a result without updatedAt takes its state as of the read', () => {
    const at = Date.parse('2026-12-01T00:00:00.000Z')
    recordTickets(db, 'claude', PARENT, { created: [ticket({ updatedAt: null })], seen: [] }, at)
    expect(stored('SAMPLE-7548')).toMatchObject({ updated_at: null, state_at: at })
    // A lookup that started before that read does not undo it; one after does.
    expect(applyTicketStates(db, ['SAMPLE-7548'], [{ id: 'SAMPLE-7548', status: 'Todo', statusType: 'unstarted' }], at - 1)).toBe(false)
    expect(stored('SAMPLE-7548')).toMatchObject({ status: 'Backlog', state_at: at })
    expect(applyTicketStates(db, ['SAMPLE-7548'], [{ id: 'SAMPLE-7548', status: 'Todo', statusType: 'unstarted' }], at + 1)).toBe(true)
    expect(stored('SAMPLE-7548')).toMatchObject({ status: 'Todo', state_at: at + 1 })
  })

  it('an undated state holds from its result line, so an old one backfilled after a newer refresh does not undo it', () => {
    const refresh = Date.parse('2026-12-01T00:00:00.000Z')
    storeTickets(db, 'claude', PARENT, { created: [{ ticket: ticket({ updatedAt: null }), at: refresh - 60_000, createdAt: null }], seen: [] }, refresh - 30_000)
    expect(stored('SAMPLE-7548')).toMatchObject({ status: 'Backlog', state_at: refresh - 60_000 })
    expect(applyTicketStates(db, ['SAMPLE-7548'], [{ id: 'SAMPLE-7548', status: 'In Progress', statusType: 'started' }], refresh)).toBe(true)

    // A get_issue result written a day before the refresh, read (backfilled) only now.
    const oldDone = ticket({ url: null, status: 'Done', statusType: 'completed', updatedAt: null })
    expect(storeTickets(db, 'claude', FORK, { created: [], seen: [{ ticket: oldDone, at: refresh - 86_400_000, createdAt: null }] }, refresh + 60_000)).toBe(false)
    expect(stored('SAMPLE-7548')).toMatchObject({ status: 'In Progress', status_type: 'started', state_at: refresh })
    // With no time at all it cannot overwrite a stored state either.
    expect(storeTickets(db, 'claude', FORK, { created: [], seen: [{ ticket: oldDone, at: null, createdAt: null }] }, refresh + 60_000)).toBe(false)
    expect(stored('SAMPLE-7548')).toMatchObject({ status: 'In Progress', state_at: refresh })
    // A line newer than the refresh does.
    expect(storeTickets(db, 'claude', FORK, { created: [], seen: [{ ticket: oldDone, at: refresh + 1, createdAt: null }] }, refresh + 60_000)).toBe(true)
    expect(stored('SAMPLE-7548')).toMatchObject({ status: 'Done', state_at: refresh + 1 })
  })

  it('a state of unknown time fills a ticket with no state, and any timed state replaces it', () => {
    const bare = ticket({ id: 'SAMPLE-5007', url: null, status: null, statusType: null, updatedAt: null })
    storeTickets(db, 'claude', FORK, { created: [], seen: [{ ticket: bare, at: null, createdAt: null }] }, 1_000)
    expect(stored('SAMPLE-5007')).toMatchObject({ status: null, state_at: null })
    const undated = { ...bare, status: 'Todo', statusType: 'unstarted' as const }
    expect(storeTickets(db, 'claude', FORK, { created: [], seen: [{ ticket: undated, at: null, createdAt: null }] }, 2_000)).toBe(true)
    expect(stored('SAMPLE-5007')).toMatchObject({ status: 'Todo', status_type: 'unstarted', state_at: null })
    expect(applyTicketStates(db, ['SAMPLE-5007'], [{ id: 'SAMPLE-5007', status: 'Done', statusType: 'completed' }], 3_000)).toBe(true)
    expect(stored('SAMPLE-5007')).toMatchObject({ status: 'Done', state_at: 3_000 })
  })

  it('orders a session tickets by when each was created, else when read, whatever order they were recorded in', () => {
    const t = (id: string) => ticket({ id, url: `https://linear.app/x/issue/${id}` })
    // The parent's record is read first; its subagent created SAMPLE-5001 earlier, its own line only says when it was written.
    storeTickets(db, 'claude', PARENT, { created: [{ ticket: t('SAMPLE-5003'), at: 5_000, createdAt: 5_000 }], seen: [] }, 9_000)
    storeTickets(db, 'claude', PARENT, { created: [{ ticket: t('SAMPLE-5001'), at: 4_000, createdAt: 1_000 }], seen: [] }, 9_000)
    storeTickets(db, 'claude', PARENT, { created: [{ ticket: t('SAMPLE-5002'), at: null, createdAt: null }] , seen: [] }, 3_000)
    expect(ticketsForSession(db, 'claude', PARENT).map((x) => x.id)).toEqual(['SAMPLE-5001', 'SAMPLE-5002', 'SAMPLE-5003'])
    expect(ticketsBySession(db).get(`claude:${PARENT}`)?.map((x) => x.id)).toEqual(['SAMPLE-5001', 'SAMPLE-5002', 'SAMPLE-5003'])
    expect(db.prepare('SELECT ticket_id, created_at FROM session_tickets ORDER BY rowid').all()).toEqual([
      { ticket_id: 'SAMPLE-5003', created_at: 5_000 },
      { ticket_id: 'SAMPLE-5001', created_at: 1_000 },
      { ticket_id: 'SAMPLE-5002', created_at: 3_000 },
    ])
  })

  it('applyTicketStates takes states as of the lookup start and leaves Linear updatedAt alone', () => {
    recordTickets(db, 'claude', PARENT, { created: [ticket()], seen: [] }, 1_000)
    const at = Date.parse('2026-12-01T00:00:00.000Z')

    expect(applyTicketStates(db, ['SAMPLE-7548'], [{ id: 'SAMPLE-7548', status: 'Backlog', statusType: 'backlog' }], at)).toBe(false)
    expect(applyTicketStates(db, ['SAMPLE-7548'], [{ id: 'SAMPLE-7548', status: 'In Progress', statusType: 'started' }], at)).toBe(true)

    expect(ticketsBySession(db).get(`claude:${PARENT}`)).toEqual([ticket({ status: 'In Progress', statusType: 'started' })])
    expect(stored('SAMPLE-7548')).toMatchObject({ updated_at: '2026-11-10T10:00:00.000Z', state_at: at, refreshed_at: at })

    // A record result from before the lookup does not undo its state, but its content still applies.
    expect(recordTickets(db, 'claude', PARENT, { created: [], seen: [ticket({ title: 'Renamed', updatedAt: '2026-11-30T00:00:00.000Z' })] }, at + 1)).toBe(
      true,
    )
    expect(stored('SAMPLE-7548')).toMatchObject({ title: 'Renamed', status: 'In Progress', status_type: 'started' })
    // One from after it does.
    recordTickets(db, 'claude', PARENT, { created: [], seen: [ticket({ status: 'Done', statusType: 'completed', updatedAt: '2026-12-01T00:00:01.000Z' })] }, at + 2)
    expect(stored('SAMPLE-7548')).toMatchObject({ status: 'Done', status_type: 'completed' })
  })

  it('applyTicketStates stamps every id it asked about, found or not, and ignores ids it did not ask about', () => {
    const t = (id: string) => ticket({ id, url: `https://linear.app/x/issue/${id}` })
    recordTickets(db, 'claude', PARENT, { created: [t('A-1'), t('A-2'), t('A-3')], seen: [] }, 1_000)

    const at = Date.parse('2026-12-01T00:00:00.000Z')
    const done = { status: 'Done', statusType: 'completed' } as const
    expect(applyTicketStates(db, ['A-1', 'A-2', 'A-404'], [{ id: 'A-1', ...done }, { id: 'A-3', ...done }], at)).toBe(true)

    expect(stored('A-1')).toMatchObject({ status: 'Done', refreshed_at: at })
    expect(stored('A-2')).toMatchObject({ status: 'Backlog', refreshed_at: at })
    expect(stored('A-3')).toMatchObject({ status: 'Backlog', refreshed_at: null })
    expect(stored('A-404')).toBeUndefined()
  })

  it('applyTicketStates skips a state when the stored one held later', () => {
    const later = ticket({ status: 'Done', statusType: 'completed', updatedAt: '2026-12-01T00:00:10.000Z' })
    recordTickets(db, 'claude', PARENT, { created: [later], seen: [] }, 1_000)
    const at = Date.parse('2026-12-01T00:00:00.000Z')
    expect(applyTicketStates(db, ['SAMPLE-7548'], [{ id: 'SAMPLE-7548', status: 'In Progress', statusType: 'started' }], at)).toBe(false)
    expect(stored('SAMPLE-7548')).toMatchObject({ status: 'Done', refreshed_at: at })
  })

  it('openTicketIds skips completed, canceled and unlinked, and rotates: least lately refreshed first, then newest linked', () => {
    const t = (id: string, statusType: LinearTicket['statusType']) => ticket({ id, url: `https://linear.app/x/issue/${id}`, statusType })
    recordTickets(db, 'claude', PARENT, { created: [t('A-1', 'backlog'), t('A-2', 'completed')], seen: [] }, 1_000)
    recordTickets(db, 'claude', FORK, { created: [t('A-3', 'canceled'), t('A-4', null)], seen: [] }, 2_000)
    recordTickets(db, 'claude', FORK, { created: [t('A-5', 'started')], seen: [t('A-6', 'started')] }, 3_000)

    expect(openTicketIds(db, 10)).toEqual(['A-5', 'A-4', 'A-1'])
    expect(openTicketIds(db, 2)).toEqual(['A-5', 'A-4'])

    // The two asked about go to the back, so the third gets its turn.
    applyTicketStates(db, ['A-5', 'A-4'], [], 10_000)
    expect(openTicketIds(db, 2)).toEqual(['A-1', 'A-5'])
    applyTicketStates(db, ['A-1'], [], 11_000)
    applyTicketStates(db, ['A-5'], [], 12_000)
    expect(openTicketIds(db, 10)).toEqual(['A-4', 'A-1', 'A-5'])
  })

  it('stores a scan per record of a session, keeps them, and forgets those no longer listed', () => {
    expect(scansOf(db, 'ticket_scans', 'claude', PARENT)).toEqual([])
    setScan(db, 'ticket_scans', 'claude', PARENT, '/records/a.jsonl', 120, 1_000)
    setScan(db, 'ticket_scans', 'claude', PARENT, '/records/a/subagents/agent-1.jsonl', 40, 1_000)
    setScan(db, 'ticket_scans', 'claude', PARENT, '/records/a.jsonl', 200, 2_000)
    expect(scansOf(db, 'ticket_scans', 'claude', PARENT)).toEqual([
      { path: '/records/a.jsonl', scannedTo: 200, scannedAt: 2_000 },
      { path: '/records/a/subagents/agent-1.jsonl', scannedTo: 40, scannedAt: 1_000 },
    ])
    expect(scansOf(db, 'ticket_scans', 'codex', PARENT)).toEqual([])

    keepScans(db, 'ticket_scans', 'claude', PARENT, 3_000)
    expect(scansOf(db, 'ticket_scans', 'claude', PARENT).map((s) => [s.scannedTo, s.scannedAt])).toEqual([
      [200, 3_000],
      [40, 3_000],
    ])
    // A session with no scan yet gets an empty-path mark.
    keepScans(db, 'ticket_scans', 'claude', FORK, 3_000)
    expect(scansOf(db, 'ticket_scans', 'claude', FORK)).toEqual([{ path: '', scannedTo: 0, scannedAt: 3_000 }])

    forgetScans(db, 'ticket_scans', 'claude', PARENT, ['/records/b.jsonl', '/records/a/subagents/agent-1.jsonl'])
    expect(scansOf(db, 'ticket_scans', 'claude', PARENT).map((s) => s.path)).toEqual(['/records/a/subagents/agent-1.jsonl'])
    expect(scansOf(db, 'ticket_scans', 'claude', FORK)).toHaveLength(1)
  })

  it('scanCandidates (ticket_scans) orders by activity and skips sessions scanned since their last activity', () => {
    const outside = (nativeRef: string, lastActivityAt: number) =>
      upsertExternalSession(db, { provider: 'claude', nativeRef, folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt })
    outside('old', 1_000)
    outside('scanned', 5_000)
    outside('rescan', 6_000)
    markDismissed(db, outside('dismissed', 9_000).id)
    // The candidates read provider, native ref and times.
    db.exec(`INSERT INTO runs (id, instruction, provider, status, native_ref, started_at, last_event_at) VALUES
      ('r1', 's', 'codex', 'idle', 'run-ref', 1_500, 7_000),
      ('r2', 's', 'codex', 'idle', 'run-ref', 1_000, 2_000),
      ('r3', 's', 'claude', 'idle', NULL, 1_000, 8_000),
      ('r4', 's', 'codex', 'idle', 'started-only', 3_000, NULL)`)
    // Scanned at its last activity: not newer, so passed over.
    setScan(db, 'ticket_scans', 'claude', 'scanned', '/p', 10, 5_000)
    setScan(db, 'ticket_scans', 'claude', 'rescan', '/p', 10, 5_500)

    expect(scanCandidates(db, 'ticket_scans', 10, [...BOTH], NOW)).toEqual([
      { provider: 'codex', nativeRef: 'run-ref' },
      { provider: 'claude', nativeRef: 'rescan' },
      { provider: 'codex', nativeRef: 'started-only' },
      { provider: 'claude', nativeRef: 'old' },
    ])
    expect(scanCandidates(db, 'ticket_scans', 2, [...BOTH], NOW)).toEqual([
      { provider: 'codex', nativeRef: 'run-ref' },
      { provider: 'claude', nativeRef: 'rescan' },
    ])
  })

  it('scanCandidates (ticket_scans) filters by provider before the limit', () => {
    db.exec(`INSERT INTO runs (id, instruction, provider, status, native_ref, started_at, last_event_at) VALUES
      ('r1', 's', 'codex', 'idle', 'codex-new', 1_000, 9_000),
      ('r2', 's', 'codex', 'idle', 'codex-newer', 1_000, 9_500),
      ('r3', 's', 'claude', 'idle', 'claude-old', 1_000, 2_000)`)
    // The two newer Codex sessions would fill a limit of 2 were they not filtered out first.
    expect(scanCandidates(db, 'ticket_scans', 2, ['claude'], NOW)).toEqual([{ provider: 'claude', nativeRef: 'claude-old' }])
    expect(scanCandidates(db, 'ticket_scans', 1, ['codex'], NOW)).toEqual([{ provider: 'codex', nativeRef: 'codex-newer' }])
    expect(scanCandidates(db, 'ticket_scans', 5, [], NOW)).toEqual([])
  })

  it('scanCandidates (ticket_scans) counts record activity, and the oldest scan among a session records', () => {
    upsertExternalSession(db, { provider: 'claude', nativeRef: 'quiet', folder: null, title: null, firstMessage: 'Q', lastActivityAt: 1_000 })
    upsertExternalSession(db, { provider: 'claude', nativeRef: 'sub', folder: null, title: null, firstMessage: 'S', lastActivityAt: 1_000 })
    setScan(db, 'ticket_scans', 'claude', 'quiet', '/q.jsonl', 10, 2_000)
    setScan(db, 'ticket_scans', 'claude', 'sub', '/s.jsonl', 10, 2_000)
    expect(scanCandidates(db, 'ticket_scans', 10, ['claude'], NOW)).toEqual([])

    // The record moved after the scan though the listing's activity did not.
    db.prepare("UPDATE external_sessions SET record_activity_at = 3_000 WHERE native_ref = 'quiet'").run()
    expect(scanCandidates(db, 'ticket_scans', 10, ['claude'], NOW)).toEqual([{ provider: 'claude', nativeRef: 'quiet' }])

    // One of the session's records is to be read again (scanned_at 0): the session is a candidate.
    setScan(db, 'ticket_scans', 'claude', 'sub', '/s/subagents/agent-1.jsonl', 10, 0)
    expect(scanCandidates(db, 'ticket_scans', 10, ['claude'], NOW)).toEqual([
      { provider: 'claude', nativeRef: 'quiet' },
      { provider: 'claude', nativeRef: 'sub' },
    ])
  })

  /** A scanned, quiet Claude session with a background job list, its record last written at `recordAt`. */
  const withJobs = (nativeRef: string, recordAt: number | null, jobs: unknown[] = [{ id: 'a1', kind: 'agent', name: null, startedAt: null, activity: null }]) => {
    upsertExternalSession(db, { provider: 'claude', nativeRef, folder: null, title: null, firstMessage: nativeRef, lastActivityAt: 1_000 })
    db.prepare('UPDATE external_sessions SET background_job_list = ?, record_activity_at = ? WHERE native_ref = ?').run(JSON.stringify(jobs), recordAt, nativeRef)
    // Scanned after everything it did: a candidate only for its jobs.
    setScan(db, 'ticket_scans', 'claude', nativeRef, `/${nativeRef}.jsonl`, 10, 1e15)
  }

  it('scanCandidates (ticket_scans) counts background jobs only while their record or an agent was written within the staleness cutoff', () => {
    const HOUR = 3_600_000
    const now = 100 * HOUR
    withJobs('fresh', now - HOUR)
    withJobs('stale', now - BACKGROUND_STALE_AFTER_MS - 1)
    withJobs('never-written', null)
    // The record went quiet long ago, but a running agent stepped lately: its jobs still count (liveBackgroundJobs).
    withJobs('agent-busy', now - 10 * HOUR, [
      { id: 'a2', kind: 'agent', name: null, startedAt: null, activity: { tool: null, text: 'Filing', at: new Date(now - 60_000).toISOString() } },
    ])
    withJobs('unreadable', now - HOUR, [])
    db.prepare("UPDATE external_sessions SET background_job_list = 'not json' WHERE native_ref = 'unreadable'").run()
    expect(scanCandidates(db, 'ticket_scans', 10, ['claude'], now)).toEqual([
      { provider: 'claude', nativeRef: 'fresh' },
      { provider: 'claude', nativeRef: 'agent-busy' },
    ])
    // Just inside the cutoff still counts; the stale one counts again as of an earlier clock.
    expect(scanCandidates(db, 'ticket_scans', 10, ['claude'], now - 2)).toContainEqual({ provider: 'claude', nativeRef: 'stale' })
  })

  it('scanCandidates (ticket_scans) puts sessions that moved since their scan before sessions there only for running jobs', () => {
    const HOUR = 3_600_000
    const now = 100 * HOUR
    // Job sessions with the newest activity of all.
    withJobs('jobs-a', now - 1_000)
    withJobs('jobs-b', now - 2_000)
    // Sessions never scanned or moved since their scan, all quieter than the job sessions.
    upsertExternalSession(db, { provider: 'claude', nativeRef: 'unscanned', folder: null, title: null, firstMessage: 'U', lastActivityAt: 3_000 })
    upsertExternalSession(db, { provider: 'claude', nativeRef: 'moved', folder: null, title: null, firstMessage: 'M', lastActivityAt: 5_000 })
    setScan(db, 'ticket_scans', 'claude', 'moved', '/moved.jsonl', 10, 4_000)
    // A job session that also moved since its scan is in the first group, once.
    withJobs('jobs-moved', now - 3_000)
    setScan(db, 'ticket_scans', 'claude', 'jobs-moved', '/jobs-moved.jsonl', 10, 0)

    expect(scanCandidates(db, 'ticket_scans', 10, ['claude'], now)).toEqual([
      { provider: 'claude', nativeRef: 'jobs-moved' },
      { provider: 'claude', nativeRef: 'moved' },
      { provider: 'claude', nativeRef: 'unscanned' },
      { provider: 'claude', nativeRef: 'jobs-a' },
      { provider: 'claude', nativeRef: 'jobs-b' },
    ])
    // With few slots, job polling cannot take them from sessions waiting to be read.
    expect(scanCandidates(db, 'ticket_scans', 2, ['claude'], now)).toEqual([
      { provider: 'claude', nativeRef: 'jobs-moved' },
      { provider: 'claude', nativeRef: 'moved' },
    ])
    expect(scanCandidates(db, 'ticket_scans', 4, ['claude'], now)).toEqual([
      { provider: 'claude', nativeRef: 'jobs-moved' },
      { provider: 'claude', nativeRef: 'moved' },
      { provider: 'claude', nativeRef: 'unscanned' },
      { provider: 'claude', nativeRef: 'jobs-a' },
    ])
  })
})
