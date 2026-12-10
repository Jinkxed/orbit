import { describe, expect, it } from 'vitest'
import { LIST_HITS_MAX, searchLists } from '../../src/shared/search'
import type { SearchLists } from '../../src/shared/search'
import type { SiteCollection } from '../../src/shared/siteCollections'
import type { Site } from '../../src/shared/sites'
import type { StandingAgent } from '../../src/shared/standing'
import { todo } from '../renderer/helpers'

const TODAY = '2026-12-08'

const site = (key: string, title: string, over: Partial<Site> = {}): Site => ({
  key: `claude-artifacts:${key}`,
  source: 'claude-artifacts',
  provider: 'claude',
  title,
  url: `https://claude.ai/artifact/${key}`,
  updatedAt: '2026-12-07T10:00:00.000Z',
  session: null,
  ...over,
})

const collection = (over: Partial<SiteCollection> = {}): SiteCollection => ({
  key: 'mcp:codex:acme:sites',
  identity: 'mcp-server:acme:sites',
  label: 'Acme Sites',
  via: 'codex',
  sites: [],
  error: null,
  readAt: null,
  hasMine: false,
  canChangeTitle: false,
  canChangeAddress: false,
  addressBreaksLinks: false,
  ...over,
})

const agent = (key: string, name: string, over: Partial<StandingAgent> = {}): StandingAgent => ({
  key,
  name,
  provider: 'claude',
  source: 'claude-desktop',
  schedule: '0 9 * * *',
  enabled: true,
  state: 'scheduled',
  lastRun: null,
  nextRunAt: null,
  runs: [],
  opens: true,
  freshness: { kind: 'live' },
  ...over,
})

const lists = (over: Partial<SearchLists> = {}): SearchLists => ({ todos: [], today: TODAY, sites: null, standing: null, ...over })

describe('searchLists', () => {
  it('finds nothing for a blank query', () => {
    const found = searchLists('   ', lists({ todos: [todo({ id: 't1', text: 'Renew the domain' })] }))
    expect(found).toEqual({ tasks: [], sites: [], agents: [] })
  })

  it('matches every word, in any case and order, and leaves out an item missing one', () => {
    const todos = [todo({ id: 't1', text: 'Renew the Acme domain' }), todo({ id: 't2', text: 'Renew the lease' }), todo({ id: 't3', text: 'Call Acme' })]
    expect(searchLists('acme RENEW', lists({ todos })).tasks.map((t) => t.id)).toEqual(['t1'])
  })

  it('lists items whose name holds every word before those matched through another field, each in list order', () => {
    const sites = {
      sites: [
        site('a', 'Board deck', { url: 'https://claude.ai/artifact/pricing-a' }),
        site('b', 'Pricing tiers'),
        site('c', 'Pricing FAQ'),
      ],
      problems: [],
      collections: [],
      collectionProblems: [],
    }
    expect(searchLists('pricing', lists({ sites })).sites.map((s) => s.title)).toEqual(['Pricing tiers', 'Pricing FAQ', 'Board deck'])
  })

  it('finds a task by the title of the session it came from', () => {
    const todos = [
      todo({ id: 't1', text: 'Send the follow-up', origin: 'session', source: { provider: 'codex', nativeRef: 'n1', title: 'Vendor call notes', runId: null, opens: true } }),
    ]
    expect(searchLists('vendor', lists({ todos })).tasks).toEqual([{ id: 't1', text: 'Send the follow-up', state: 'open', dueOn: null }])
  })

  it('searches only the tasks the Tasks tab shows: open ones, and those closed this week', () => {
    const todos = [
      todo({ id: 'open', text: 'Draft plan' }),
      todo({ id: 'done-now', text: 'Draft memo', state: 'done', closedAt: '2026-12-07T15:00:00.000Z' }),
      // todos.list sends a day more of closed ones than Done this week keeps: never a result with no row to land on.
      todo({ id: 'done-old', text: 'Draft brief', state: 'done', closedAt: '2026-11-25T15:00:00.000Z' }),
    ]
    expect(searchLists('draft', lists({ todos })).tasks.map((t) => [t.id, t.state])).toEqual([
      ['open', 'open'],
      ['done-now', 'done'],
    ])
  })

  it('searches open tasks of every kind: agent work and checks too, not only Yours', () => {
    const todos = [
      todo({ id: 'yours', text: 'Draft plan' }),
      todo({ id: 'agent', text: 'Draft the migration', kind: 'agent' }),
      todo({ id: 'check', text: 'Draft deploy looks right', kind: 'check' }),
      todo({ id: 'closed-check', text: 'Draft old check', kind: 'check', state: 'done', closedAt: '2026-12-07T15:00:00.000Z' }),
    ]
    expect(searchLists('draft', lists({ todos })).tasks.map((t) => t.id)).toEqual(['yours', 'agent', 'check', 'closed-check'])
  })

  it('finds collection sites, marked with the CLI they sign in with and named by the collection, before source sites', () => {
    const sites = {
      sites: [site('a', 'Launch notes')],
      problems: [],
      collections: [
        collection({
          sites: [{ key: 'mcp:codex:acme:sites:s1', id: 's1', title: 'Launch page', url: null, updatedAt: '2026-12-01T10:00:00.000Z', name: null, mine: false, owner: 'Dana' }],
        }),
      ],
      collectionProblems: [],
    }
    expect(searchLists('launch', lists({ sites })).sites).toEqual([
      { key: 'mcp:codex:acme:sites:s1', title: 'Launch page', url: null, provider: 'codex', where: 'Acme Sites', updatedAt: '2026-12-01T10:00:00.000Z' },
      {
        key: 'claude-artifacts:a',
        title: 'Launch notes',
        url: 'https://claude.ai/artifact/a',
        provider: 'claude',
        where: 'Claude artifacts',
        updatedAt: '2026-12-07T10:00:00.000Z',
      },
    ])
  })

  it('does not match a site by where it is listed alone', () => {
    const sites = { sites: [site('a', 'Offsite agenda')], problems: [], collections: [], collectionProblems: [] }
    expect(searchLists('artifacts', lists({ sites })).sites).toEqual([])
  })

  it('finds standing agents by name, with where their source is named and their latest run', () => {
    const standing = {
      agents: [
        agent('claude-desktop:a', 'Morning brief', { lastRun: { id: 'r1', at: '2026-12-08T09:00:00.000Z', result: 'ok', opens: true } }),
        agent('codex-cloud:b', 'Nightly triage', { provider: 'codex', source: 'codex-cloud' }),
      ],
      problems: [],
    }
    expect(searchLists('brief', lists({ standing })).agents).toEqual([
      { key: 'claude-desktop:a', name: 'Morning brief', provider: 'claude', where: 'Claude scheduled tasks', lastRunAt: '2026-12-08T09:00:00.000Z' },
    ])
    expect(searchLists('triage', lists({ standing })).agents.map((a) => a.lastRunAt)).toEqual([null])
  })

  it(`answers at most ${LIST_HITS_MAX} of each kind`, () => {
    const todos = Array.from({ length: LIST_HITS_MAX + 5 }, (_, i) => todo({ id: `t${i}`, text: `Review ${i}` }))
    const found = searchLists('review', lists({ todos }))
    expect(found.tasks).toHaveLength(LIST_HITS_MAX)
    expect(found.tasks[0]!.id).toBe('t0')
  })
})
