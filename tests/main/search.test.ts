import { describe, expect, it } from 'vitest'
import { searchEverything } from '../../src/main/search'
import type { SearchSources } from '../../src/main/search'
import type { StandingAgent } from '../../src/shared/standing'
import { todo } from '../renderer/helpers'

const agent: StandingAgent = {
  key: 'claude-desktop:brief',
  name: 'Morning brief',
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
}

const sources = (over: Partial<SearchSources> = {}): SearchSources => ({
  sessions: () => [],
  todos: () => [todo({ id: 't1', text: 'Write the morning brief' })],
  sites: () => Promise.resolve({ sites: [], problems: [], collections: [], collectionProblems: [] }),
  standing: () => Promise.resolve({ agents: [agent], problems: [] }),
  ...over,
})

const boom = (message: string) => () => {
  throw new Error(message)
}

describe('searchEverything', () => {
  it('answers the sessions, beside the tasks, sites and agents matching', async () => {
    const found = await searchEverything('brief', sources())
    expect(found).toEqual({
      sessions: [],
      tasks: [{ id: 't1', text: 'Write the morning brief', state: 'open', dueOn: null }],
      sites: [],
      agents: [{ key: 'claude-desktop:brief', name: 'Morning brief', provider: 'claude', where: 'Claude scheduled tasks', lastRunAt: null }],
    })
  })

  it('a hub this launch did not make finds nothing and is no error', async () => {
    const found = await searchEverything('brief', sources({ sites: () => undefined, standing: () => undefined }))
    expect(found.agents).toEqual([])
    expect(found.sites).toEqual([])
    expect(found.error).toBeUndefined()
  })

  it('a kind that cannot be read is named with why, and the others still answer', async () => {
    const found = await searchEverything(
      'brief',
      sources({ sites: () => Promise.reject(new Error('saved copy unreadable')), todos: boom('database is locked') }),
    )
    expect(found.agents.map((a) => a.name)).toEqual(['Morning brief'])
    expect(found.tasks).toEqual([])
    expect(found.error).toBe('Tasks could not be searched: database is locked. Sites could not be searched: saved copy unreadable.')
  })

  it('a session index that cannot be read is named Sessions, and the others still answer', async () => {
    const found = await searchEverything('brief', sources({ sessions: boom('no session index') }))
    expect(found.sessions).toEqual([])
    expect(found.tasks.map((t) => t.id)).toEqual(['t1'])
    expect(found.agents.map((a) => a.name)).toEqual(['Morning brief'])
    expect(found.error).toBe('Sessions could not be searched: no session index.')
  })

  it('fails only when every kind failed', async () => {
    await expect(
      searchEverything('brief', { sessions: boom('a'), todos: boom('b'), sites: boom('c'), standing: boom('d') }),
    ).rejects.toThrow(
      'Sessions could not be searched: a. Tasks could not be searched: b. Sites could not be searched: c. Agents could not be searched: d.',
    )
  })

  it('fails when every kind this launch has failed, a hub it did not make counting as none', async () => {
    await expect(
      searchEverything('brief', { sessions: boom('a'), todos: boom('b'), sites: () => undefined, standing: () => undefined }),
    ).rejects.toThrow('Sessions could not be searched: a. Tasks could not be searched: b.')
  })

  it('names the failures in kind order whatever order they settle in, each a sentence', async () => {
    const later = (message: string, ms: number) => () => new Promise<never>((_, reject) => setTimeout(() => reject(new Error(message)), ms))
    const found = await searchEverything('brief', sources({ sites: later('sites gone', 20), standing: later('Agents store moved.', 1) }))
    expect(found.error).toBe('Sites could not be searched: sites gone. Agents could not be searched: Agents store moved.')
  })
})
