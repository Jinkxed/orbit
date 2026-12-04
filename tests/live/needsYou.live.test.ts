import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { shortOrbitHome } from '../processes'

// Real Claude turns through Orbit's supervisor, judged by real Haiku housekeeping, in a temp ORBIT_HOME (kept and
// printed, so the built app can be opened on it). A run whose turn ends asking two questions in plain text puts its
// goal in Needs you; a run that ends with finished work stays out.
describe.skipIf(process.env['ORBIT_LIVE'] !== '1')('Needs you for a question written as text (live)', () => {
  it('a goal run that asks in text needs you; a finished goal-less run does not', async () => {
    // Short, for the keeper sockets under it.
    const home = shortOrbitHome()
    process.env['ORBIT_HOME'] = home
    const { openDb } = await import('../../src/main/store/db')
    const { dbPath } = await import('../../src/main/paths')
    const { setSetting } = await import('../../src/main/store/settings')
    const { createGoal, listGoals } = await import('../../src/main/store/goals')
    const { getRun, listLooseRuns } = await import('../../src/main/store/runs')
    const { HousekeeperJobs, housekeeperFromSettings } = await import('../../src/main/housekeeper-jobs')
    const { isActive } = await import('../../src/shared/status')
    const { RunSupervisor } = await import('../../src/main/supervisor')
    const { ClaudeAdapter } = await import('../../src/main/providers/claude/adapter')
    const { CodexAdapter } = await import('../../src/main/providers/codex/adapter')
    const { skillInjector } = await import('../../src/main/skills/catalog')

    const db = openDb(dbPath())
    setSetting(db, 'housekeeping.backend', 'claude')
    const jobs = new HousekeeperJobs(db, housekeeperFromSettings(db, () => null), () => {})
    const claude = new ClaudeAdapter({ injectSkills: skillInjector(db, 'claude') })
    const sup = new RunSupervisor(db, { claude, codex: new CodexAdapter({ injectSkills: skillInjector(db, 'codex') }) }, () => {}, jobs)
    const goal = createGoal(db, { title: 'Quarterly report', icon: 'target', color: 'fg-data-blue' })
    const folder = mkdtempSync(join(tmpdir(), 'orbit-needsyou-work-'))
    const opts = { folder, model: 'claude-haiku-5-5' }
    const ask = await sup.startRun(
      goal.id,
      'claude',
      {
        text:
          'Do not use any tools. Reply with one short sentence saying you need my call, then ask me exactly two numbered ' +
          'questions: 1. should the report use a table or a bulleted list? 2. should it cover Q3 only or the whole year? ' +
          'Then stop and wait for my answers.',
        images: [],
      },
      opts,
    )
    const done = await sup.startRun(null, 'claude', { text: 'Do not use any tools. Reply with exactly: Done, the file is saved.', images: [] }, opts)
    const settled = async (id: string): Promise<string> => {
      for (let i = 0; i < 360; i++) {
        const status = getRun(db, id)!.status
        if (!isActive(status)) return status
        await new Promise((r) => setTimeout(r, 500))
      }
      return 'timeout'
    }
    expect([await settled(ask.id), await settled(done.id)]).toEqual(['idle', 'idle'])
    await jobs.idle()

    const g = listGoals(db).find((x) => x.id === goal.id)!
    const loose = listLooseRuns(db).find((l) => l.run.id === done.id)!
    console.log(`live needs-you (ORBIT_HOME ${home}):`, JSON.stringify({ goal: [g.status, g.summary], done: loose.waitingReason ?? null }))
    expect(getRun(db, ask.id)!.waitsOnYou).toBe(true)
    expect(g.status).toBe('needs_you')
    expect(loose.waitingReason).toBeUndefined()
    jobs.dispose()
    await claude.dispose()
  }, 240_000)
})
