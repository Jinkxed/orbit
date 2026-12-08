// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { dotStanding, type DotStandingDeps } from '../../../src/main/standing/dot'
import type { DotStatus } from '../../../src/shared/dot'
import type { BackgroundJob, Run } from '../../../src/shared/types'

const READY: DotStatus = { state: 'ready', name: 'Pip', roomId: 'room-1', live: true }
const LAST = '2026-12-07T10:00:00.000Z'
const run = { id: 'run-dot', lastEventAt: '2026-12-07T09:00:00.000Z' } as Run
const task = (id: string, startedAt: string): BackgroundJob => ({ id, kind: 'agent', name: id, startedAt, activity: null })

function reader(over: Partial<DotStandingDeps> = {}) {
  return dotStanding({
    status: () => READY,
    run: () => run,
    confirming: () => false,
    typing: () => false,
    tasks: () => [],
    lastMessageAt: async () => LAST,
    ...over,
  })
}

describe('dotStanding', () => {
  it('lists the connected dot once, idle as of its newest message, opening its session in Orbit', async () => {
    expect(await reader().read()).toEqual([
      {
        key: 'dot:room-1',
        provider: 'dot',
        source: 'dot',
        name: 'Pip',
        schedule: null,
        enabled: null,
        state: 'idle',
        lastRun: { id: 'latest', at: LAST, result: 'ok', opens: false },
        nextRunAt: null,
        runs: [{ id: 'latest', at: LAST, result: 'ok', opens: false }],
        opens: true,
        session: { type: 'run', id: 'run-dot' },
        freshness: { kind: 'live' },
      },
    ])
    // It links nowhere outside Orbit.
    expect(await reader().link('room-1')).toBeNull()
  })

  it('runs while it types, or since the earliest task it delegated that still runs', async () => {
    expect((await reader({ typing: () => true }).read())[0]).toMatchObject({ state: 'running', lastRun: { result: 'running', at: LAST } })
    const tasks = () => [task('b', '2026-12-07T08:30:00.000Z'), task('a', '2026-12-07T08:00:00.000Z')]
    expect((await reader({ tasks }).read())[0]).toMatchObject({ state: 'running', lastRun: { result: 'running', at: '2026-12-07T08:00:00.000Z' } })
  })

  it('needs you while a confirmation waits, over typing and tasks', async () => {
    const agent = (await reader({ confirming: (id) => id === 'run-dot', typing: () => true, tasks: () => [task('a', LAST)] }).read())[0]
    expect(agent).toMatchObject({ state: 'needs-you', lastRun: { result: 'needs-you' } })
  })

  it('with no Orbit run on its room yet: listed, but nothing to open, and as of its newest message', async () => {
    const [agent] = await reader({ run: () => null, confirming: () => true }).read()
    expect(agent).toMatchObject({ state: 'idle', opens: false, lastRun: { at: LAST } })
    expect(agent!.session).toBeUndefined()
    // Nothing mirrored and no run: no last run to show.
    expect((await reader({ run: () => null, lastMessageAt: async () => null }).read())[0]!.lastRun).toBeNull()
  })

  it('is absent while the dot is off, looking or not on the account, and a failed dot is its problem', async () => {
    for (const status of [{ state: 'off' }, { state: 'looking' }, { state: 'none' }] as DotStatus[]) {
      expect(await reader({ status: () => status }).read()).toEqual([])
    }
    await expect(reader({ status: () => ({ state: 'error', error: 'Could not find your dot: HTTP 503' }) }).read()).rejects.toThrow('Could not find your dot: HTTP 503')
  })
})
