import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { waitUntil } from '../processes'

// A shift run end to end on real Claude (Haiku), through Orbit's supervisor and the shifts runner, as Start on a custom
// group does it: one item in a disposable git project (its session works in a worktree of its own and its check runs
// there), one in a plain folder with no check (its session works in the folder). The data root is the temp one
// setup.ts gives every live file; the folders are temp folders: never a real project.
describe.skipIf(process.env['ORBIT_LIVE'] !== '1')('a shift run on real sessions (live)', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-shiftrun-live-')))
  const repo = join(root, 'project')
  const plain = join(root, 'notes')
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

  afterAll(() => {
    // The worktree is registered in the project's git: remove it there before the folders go.
    try {
      git(repo, 'worktree', 'prune')
    } catch {
      // The project may never have been made.
    }
    rmSync(root, { recursive: true, force: true })
  })

  it('runs both items as ordinary sessions, checks the repo one in its worktree, and records the brief', async () => {
    mkdirSync(repo)
    mkdirSync(plain)
    git(repo, 'init', '--quiet', '-b', 'main')
    writeFileSync(join(repo, 'value.txt'), 'old\n')
    git(repo, 'add', '.')
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'base')

    const { openDb } = await import('../../src/main/store/db')
    const { dbPath } = await import('../../src/main/paths')
    const { getRun: getSession } = await import('../../src/main/store/runs')
    const { addItem, groupItems, runItem, shiftLinks, shiftsState } = await import('../../src/main/store/shifts')
    const { RunSupervisor } = await import('../../src/main/supervisor')
    const { ClaudeAdapter } = await import('../../src/main/providers/claude/adapter')
    const { CodexAdapter } = await import('../../src/main/providers/codex/adapter')
    const { FakeAdapter } = await import('../../src/main/providers/fake')
    const { skillInjector } = await import('../../src/main/skills/catalog')
    const { ShiftRunner } = await import('../../src/main/shifts/runner')
    const { workspacesDir } = await import('../../src/main/shifts/workspace')
    const { DEFAULT_SHIFT_SETTINGS, runSummary } = await import('../../src/shared/shifts')
    const { parseSchedule } = await import('../../src/shared/schedule')

    const db = openDb(dbPath())
    const claude = new ClaudeAdapter({ injectSkills: skillInjector(db, 'claude') })
    let runner: InstanceType<typeof ShiftRunner> | null = null
    const sup = new RunSupervisor(
      db,
      { claude, codex: new CodexAdapter({ injectSkills: skillInjector(db, 'codex') }), gemini: new FakeAdapter('gemini'), dot: new FakeAdapter('dot') },
      () => runner?.sessionsChanged(),
      { onTurnEnded: (run) => runner?.turnEnded(run) },
    )
    runner = new ShiftRunner({
      db,
      runs: { startRun: (p, m, o) => sup.startRun(p, m, o), continueRun: (r, m) => sup.continueRun(r, m), interrupt: (r) => sup.interrupt(r) },
      settings: () => ({ ...DEFAULT_SHIFT_SETTINGS, nightDays: [], keepAwake: false }),
      schedule: () => parseSchedule(null),
      startingChoice: () => ({ provider: 'claude', model: 'claude-haiku-5-5', effort: null, fast: false }),
      changed: () => {},
    })

    const inRepo = addItem(db, {
      task: 'Change the contents of value.txt from "old" to "new" (one line, ending in a newline). Change nothing else.',
      folder: repo,
      model: null,
      effort: null,
      check: 'grep -qx new value.txt',
      sourceRunId: null,
      groupId: null,
    })
    const inFolder = addItem(db, {
      task: 'Create a file named done.txt in the current folder containing exactly the word ready. Do nothing else.',
      folder: plain,
      model: null,
      effort: null,
      check: '',
      sourceRunId: null,
      groupId: null,
    })
    const group = groupItems(db, 'Live group', [inRepo.id, inFolder.id])
    const run = runner.start(group.id)
    const finished = () => shiftsState(db).past.find((r) => r.id === run.id) ?? null
    try {
      const runItemsNow = () => shiftsState(db).active.flatMap((r) => r.items.map((i) => [i.phase, i.phaseDetail]))
      await waitUntil(() => {
        if (!finished()) throw new Error(`the shift run is not finished: ${JSON.stringify(runItemsNow())}`)
      })
      const done = finished()!
      console.log('live shift run:', JSON.stringify(done, null, 2))

      const repoItem = done.items.find((i) => i.id === inRepo.id)!
      const folderItem = done.items.find((i) => i.id === inFolder.id)!
      expect([repoItem.phase, folderItem.phase]).toEqual(['done', 'done'])
      expect(runSummary(done)).toBe('2 of 2 done')

      // The repo item worked in a worktree of its own on a shift branch, and its check passed there.
      const repoRow = runItem(db, inRepo.id)!
      expect(repoRow.branch).toMatch(/^orbit\/shift-/)
      expect(realpathSync(repoRow.workspace!).startsWith(realpathSync(workspacesDir()))).toBe(true)
      expect(getSession(db, repoItem.runId!)!.folder).toBe(repoRow.workspace)
      expect(readFileSync(join(repoRow.workspace!, 'value.txt'), 'utf8').trim()).toBe('new')
      expect(repoItem.check).toEqual({ command: 'grep -qx new value.txt', result: 'passed', detail: null })
      expect(repoItem.changes).toMatchObject({ files: 1 })
      expect(repoItem.summary).toBeTruthy()
      // The project's own checkout is untouched.
      expect(readFileSync(join(repo, 'value.txt'), 'utf8')).toBe('old\n')
      expect(git(repo, 'status', '--porcelain')).toBe('')

      // The plain folder item worked in the folder itself, with no check and no branch.
      const folderRow = runItem(db, inFolder.id)!
      expect(folderRow.workspace).toBe(plain)
      expect(folderRow.branch).toBeNull()
      expect(folderItem.check).toBeNull()
      expect(existsSync(join(plain, 'done.txt'))).toBe(true)
      expect(folderItem.summary).toBeTruthy()

      // Each item's session card carries the shift's state.
      const links = shiftLinks(db)
      expect(links.get(repoItem.runId!)).toMatchObject({ role: 'worker', label: 'Live group: Done', shiftRunId: run.id })
      expect(links.get(folderItem.runId!)).toMatchObject({ role: 'worker', label: 'Live group: Done', shiftRunId: run.id })
    } finally {
      // A failed or timed-out wait leaves sessions working: they are stopped, so no Claude process outlives the test.
      if (!finished()) await runner.stop(run.id).catch(() => {})
      runner.close()
      await claude.dispose()
    }
  }, 660_000)
})
