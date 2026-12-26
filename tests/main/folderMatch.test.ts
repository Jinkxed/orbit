// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StatementSync, type DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setBackgroundAccess } from '../../src/main/backgroundAccess'
import { checkFolder, folderNames, MARGIN, MIN_SCORE, MIN_SESSIONS, scores, suggestFolder, words, type FolderHistory } from '../../src/main/folderMatch'
import { dbPath } from '../../src/main/paths'
import { openDb, transaction } from '../../src/main/store/db'
import { upsertExternalSession } from '../../src/main/store/external'
import { refreshFolders } from '../../src/main/store/folderIndex'
import { createRun } from '../../src/main/store/runs'
import { composerFolders, recentFolders } from '../../src/main/recentFolders'
import { SCRATCH } from '../../src/shared/thread'

describe('words', () => {
  it('splits camelCase and snake_case, lowercases, and drops short words, numbers and common words', () => {
    expect(words('SessionComposer: the ModelPicker v12 at 2026 is an ok snake_case_name, please')).toEqual(
      new Set(['session', 'composer', 'model', 'picker', 'v12', 'snake', 'case', 'name']),
    )
  })

  it('keeps each word once', () => {
    expect(words('Thread view, thread VIEW, threadView')).toEqual(new Set(['thread', 'view']))
  })

  it('gives nothing for text of common words, short words and numbers alone', () => {
    expect(words('can you do it for me, 42 of 1000?')).toEqual(new Set())
  })
})

/** Example folders: each with its names and a few past sessions (a name, then the first message). */
const ORBIT: FolderHistory = {
  folder: '/w/orbit',
  names: ['orbit'],
  sessions: [
    'Thread view scroll\nThe thread view jumps when a codex message streams in',
    'Model picker effort\nAdd effort levels to the model picker in the composer',
    'Composer attachments\nPasting an image into the composer drops it from the thread',
    'Codex reattach\nCodex sessions lose their thread view after a restart',
    'Board cards\nWaiting cards on the board should open the thread view',
    'Model picker fast mode\nThe model picker should show fast mode for codex',
  ],
}
const LEGAL: FolderHistory = {
  folder: '/w/legal',
  names: ['legal'],
  sessions: [
    'DPA review\nReview the Acme DPA against our data processing playbook',
    'MSA redlines\nRedline the vendor MSA indemnification clause',
    'RFP answers\nDraft answers to the security RFP questionnaire',
    'NDA triage\nTriage the mutual NDA from Globex',
    'Contract playbook\nUpdate the contract review playbook with the DPA fallback positions',
  ],
}
const JUNIPER: FolderHistory = {
  folder: '/w/juniper',
  names: ['juniper'],
  sessions: [
    'Lesson builder\nThe lesson builder loses the quiz order',
    'Quiz grading\nQuiz grading rounds scores wrong',
    'Lesson export\nExport a lesson to PDF for print',
  ],
}
const ORCHARD: FolderHistory = {
  folder: '/w/orchard',
  names: ['orchard'],
  sessions: [
    'Morning brief\nThe morning brief misses calendar events',
    'Calendar sync\nCalendar sync duplicates recurring events',
    'Inbox sweep\nSweep the inbox into the morning brief',
  ],
}
const BEACON: FolderHistory = {
  folder: '/w/beacon',
  names: ['beacon'],
  sessions: [
    'Scanner findings\nDedupe scanner findings across repos',
    'Finding severity\nSet the severity of each scanner finding',
    'Pentest report\nExport the pentest report with its findings',
  ],
}
const FOLDERS = [ORBIT, LEGAL, JUNIPER, ORCHARD, BEACON]

/** Words only Orbit's sessions use, several of them by two sessions or more. */
const ORBIT_PROMPT = 'the model picker in the composer forgets the effort level for codex'

describe('scores', () => {
  it("scores the folder whose sessions use the prompt's words, and nothing for folders that use none of them", () => {
    const got = scores(FOLDERS, ORBIT_PROMPT)
    // model, picker, composer and codex are each used by two or more Orbit sessions (1 each), effort by one (0.5);
    // forgets and level by none. Every one is Orbit's alone, so each weighs log(5 folders / 1).
    expect(got.get('/w/orbit')).toBeCloseTo(4.5 * Math.log(5), 10)
    for (const other of ['/w/legal', '/w/juniper', '/w/orchard', '/w/beacon']) expect(got.get(other)).toBe(0)
  })

  it('counts a word every folder uses for nothing', () => {
    const everywhere = FOLDERS.map((h) => ({ ...h, sessions: [...h.sessions, 'Release notes\nWrite the release notes', 'Release check\nCheck the release'] }))
    expect([...scores(everywhere, 'release').values()]).toEqual([0, 0, 0, 0, 0])
  })

  it("weighs a folder's own name NAME_WEIGHT times a word two of its sessions use", () => {
    const got = scores(FOLDERS, 'juniper')
    expect(got.get('/w/juniper')).toBeCloseTo(3 * Math.log(5), 10)
    expect(scores(FOLDERS, 'lesson').get('/w/juniper')).toBeCloseTo(Math.log(5), 10)
  })
})

describe('suggestFolder', () => {
  it("suggests the folder whose sessions use the prompt's words when another was picked", () => {
    expect(suggestFolder(FOLDERS, '/w/legal', ORBIT_PROMPT)).toBe('/w/orbit')
    expect(suggestFolder(FOLDERS, '/w/legal', 'triage the NDA from Globex')).toBeNull()
    expect(suggestFolder(FOLDERS, '/w/orbit', 'review the DPA and the MSA against the playbook, then the RFP')).toBe('/w/legal')
  })

  it('suggests nothing when the prompt is already in the right folder', () => {
    expect(suggestFolder(FOLDERS, '/w/orbit', ORBIT_PROMPT)).toBeNull()
  })

  it('never suggests a folder on its name alone, however many folders make the name rare', () => {
    // Twelve folders: a name word alone scores 3 * ln(12), past MIN_SCORE.
    const many: FolderHistory[] = Array.from({ length: 10 }, (_, i) => ({
      folder: `/w/other-${i}`,
      names: [`other-${i}`],
      sessions: ['triage the weekly inbox', 'draft the board update', 'summarize the meeting notes'],
    }))
    const worktree: FolderHistory = {
      folder: '/w/folder-check',
      names: ['folder-check'],
      sessions: ['the composer nudge holds the start', 'composer nudge buttons read verbatim', 'score the composer prompt'],
    }
    const vault: FolderHistory = { folder: '/w/vault', names: ['vault'], sessions: ['journal entry', 'reading list', 'trip plans'] }
    const histories = [...many, worktree, vault]
    expect(scores(histories, 'check my calendar for tomorrow').get('/w/folder-check')).toBeGreaterThanOrEqual(MIN_SCORE)
    expect(suggestFolder(histories, '/w/vault', 'check my calendar for tomorrow')).toBeNull()
    // With a word its sessions used too, it is suggested.
    expect(suggestFolder(histories, '/w/vault', 'check the composer nudge')).toBe('/w/folder-check')
  })

  it('suggests nothing for a prompt with no words to match: files alone, or only common words', () => {
    expect(suggestFolder(FOLDERS, '/w/legal', '')).toBeNull()
    expect(suggestFolder(FOLDERS, '/w/legal', 'can you do this for me please')).toBeNull()
  })

  it('suggests nothing when the prompt names the folder picked, whatever else it says', () => {
    expect(suggestFolder(FOLDERS, '/w/legal', `legal: ${ORBIT_PROMPT}`)).toBeNull()
    // The same words without the name move it, so the name is what kept it.
    expect(suggestFolder(FOLDERS, '/w/legal', `please: ${ORBIT_PROMPT}`)).toBe('/w/orbit')
  })

  it('keeps a prompt naming the folder picked even when that name scores next to nothing', () => {
    // Legal's repository is named cypress, a word three other folders' sessions use too: naming it adds little to
    // Legal's score, far below MARGIN, so only the name rule keeps the prompt where it is.
    const mention = (h: FolderHistory) => ({ ...h, sessions: [...h.sessions, 'Cypress sync\nSync with the Cypress team'] })
    const histories = [ORBIT, { ...LEGAL, names: ['legal', 'cypress'] }, mention(JUNIPER), mention(ORCHARD), mention(BEACON)]
    const prompt = `for cypress: ${ORBIT_PROMPT}`
    const got = scores(histories, prompt)
    expect(got.get('/w/orbit')!).toBeGreaterThanOrEqual(MARGIN * got.get('/w/legal')!)
    expect(suggestFolder(histories, '/w/legal', prompt)).toBeNull()
    // Picked elsewhere, where cypress is only a word its sessions used, the prompt is Orbit's.
    expect(suggestFolder(histories, '/w/juniper', prompt)).toBe('/w/orbit')
  })

  it('suggests nothing for a generic prompt', () => {
    expect(suggestFolder(FOLDERS, '/w/legal', 'can you help me fix this bug, it broke again')).toBeNull()
    expect(suggestFolder(FOLDERS, SCRATCH, 'what should I work on today')).toBeNull()
  })

  it('suggests nothing below MIN_SCORE: one shared word is not enough', () => {
    expect(scores(FOLDERS, 'the codex one').get('/w/orbit')).toBeLessThan(MIN_SCORE)
    expect(suggestFolder(FOLDERS, '/w/legal', 'the codex one')).toBeNull()
  })

  it('never suggests a folder inside the one picked, or one holding it', () => {
    const worktree: FolderHistory = { folder: '/w/orbit/.claude/worktrees/scroll', names: ['scroll'], sessions: ['Flaky test\nThe flaky test again'] }
    const histories = [...FOLDERS, worktree]
    // Picked anywhere else, the prompt is Orbit's.
    expect(suggestFolder(histories, '/w/legal', ORBIT_PROMPT)).toBe('/w/orbit')
    // Picked in Orbit's worktree, Orbit holds it: the same work.
    expect(suggestFolder(histories, worktree.folder, ORBIT_PROMPT)).toBeNull()
    // And a folder inside the one picked is never suggested either.
    const pkg: FolderHistory = { ...ORBIT, folder: '/w/legal/tools/orbit-copy', names: ['orbit-copy'] }
    expect(suggestFolder([LEGAL, JUNIPER, ORCHARD, BEACON, pkg], '/w/juniper', ORBIT_PROMPT)).toBe('/w/legal/tools/orbit-copy')
    expect(suggestFolder([LEGAL, JUNIPER, ORCHARD, BEACON, pkg], '/w/legal', ORBIT_PROMPT)).toBeNull()
  })

  it('suggests a folder with fewer than MIN_SESSIONS sessions only when the prompt names it', () => {
    const receipts: FolderHistory = {
      folder: '/w/receipts',
      names: ['receipts'],
      sessions: ['Invoice parser\nParse the invoice totals from the scanned invoice', 'Invoice parser totals\nInvoice totals mismatch in the parser'],
    }
    expect(receipts.sessions.length).toBeLessThan(MIN_SESSIONS)
    const histories = [...FOLDERS, receipts]
    const prompt = 'the scanned invoice parser totals mismatch'
    expect(scores(histories, prompt).get('/w/receipts')).toBeGreaterThanOrEqual(MIN_SCORE)
    expect(suggestFolder(histories, '/w/legal', prompt)).toBeNull()
    expect(suggestFolder(histories, '/w/legal', `in receipts, ${prompt}`)).toBe('/w/receipts')
  })

  it('suggests from Scratch, which has no history and scores nothing', () => {
    expect(suggestFolder(FOLDERS, SCRATCH, ORBIT_PROMPT)).toBe('/w/orbit')
    expect(suggestFolder(FOLDERS, SCRATCH, 'review the DPA and the MSA against the playbook, then the RFP')).toBe('/w/legal')
  })

  it('suggests nothing when two folders match about equally (MARGIN)', () => {
    const prompt = 'review the codex composer model picker thread view against the DPA MSA RFP contract playbook'
    const got = scores(FOLDERS, prompt)
    const orbit = got.get('/w/orbit')!
    const legal = got.get('/w/legal')!
    // Each is a confident match on its own, but neither is MARGIN times the other.
    expect(orbit).toBeGreaterThanOrEqual(MIN_SCORE)
    expect(legal).toBeGreaterThanOrEqual(MIN_SCORE)
    expect(orbit).toBeLessThan(MARGIN * legal)
    expect(suggestFolder(FOLDERS, '/w/juniper', prompt)).toBeNull()
  })

  it("suggests nothing when the picked folder's own score is within MARGIN of the best", () => {
    // Juniper's words and Orbit's in one prompt, Juniper picked: Orbit does not beat it by MARGIN.
    const prompt = 'the lesson builder quiz grading export in the model picker composer codex'
    const got = scores(FOLDERS, prompt)
    expect(got.get('/w/orbit')!).toBeGreaterThanOrEqual(MIN_SCORE)
    expect(got.get('/w/orbit')!).toBeLessThan(MARGIN * got.get('/w/juniper')!)
    expect(suggestFolder(FOLDERS, '/w/juniper', prompt)).toBeNull()
  })

  it('suggests nothing with fewer than two folders', () => {
    expect(suggestFolder([ORBIT], SCRATCH, ORBIT_PROMPT)).toBeNull()
    expect(suggestFolder([], SCRATCH, ORBIT_PROMPT)).toBeNull()
  })
})

describe('folderNames', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orbit-folder-names-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  /** A folder at `name` under the test's temp folder, with the files given (path to content). */
  function folderWith(name: string, files: Record<string, string>): string {
    const f = join(dir, name)
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(f, path, '..'), { recursive: true })
      writeFileSync(join(f, path), content)
    }
    mkdirSync(f, { recursive: true })
    return f
  }

  it("names a folder by its last name, its package's name without the scope, and its git origin's repository", async () => {
    const f = folderWith('web', {
      'package.json': JSON.stringify({ name: '@example-org/roadmap-web', version: '1.0.0' }),
      '.git/config':
        '[core]\n\tbare = false\n[remote "upstream"]\n\turl = git@github.com:someone/upstream-repo.git\n' +
        '[remote "origin"]\n\turl = git@github.com:example-org/cypress.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n',
    })
    expect(await folderNames(f)).toEqual(['web', 'roadmap-web', 'cypress'])
  })

  it('reads an https origin without .git, and a package name with no scope', async () => {
    const f = folderWith('checkout', {
      'package.json': JSON.stringify({ name: 'orbit' }),
      '.git/config': '[remote "origin"]\n\turl = https://github.com/Jinkxed/orbit-app\n',
    })
    expect(await folderNames(f)).toEqual(['checkout', 'orbit', 'orbit-app'])
  })

  it('names a folder with no package or repository, or a package.json that does not parse, by its last name alone', async () => {
    expect(await folderNames(folderWith('plain', {}))).toEqual(['plain'])
    expect(await folderNames(folderWith('broken', { 'package.json': '{ not json' }))).toEqual(['broken'])
    expect(await folderNames(folderWith('nameless', { 'package.json': JSON.stringify({ version: '1.0.0' }) }))).toEqual(['nameless'])
  })

  it('reads nothing inside a folder background work may not touch', async () => {
    const f = folderWith('guarded', { 'package.json': JSON.stringify({ name: 'secret-pkg' }), '.git/config': '[remote "origin"]\n\turl = git@github.com:a/secret.git\n' })
    setBackgroundAccess((path) => !path.startsWith(f))
    expect(await folderNames(f)).toEqual(['guarded'])
  })

  it('reads a folder in full once background work may touch it, not keeping the last name it had alone', async () => {
    const f = folderWith('granted', { 'package.json': JSON.stringify({ name: 'granted-pkg' }) })
    setBackgroundAccess((path) => !path.startsWith(f))
    expect(await folderNames(f)).toEqual(['granted'])
    setBackgroundAccess(() => true)
    expect(await folderNames(f)).toEqual(['granted', 'granted-pkg'])
  })

  it("names a linked worktree and a repository's subfolder by the repository's origin", async () => {
    const repo = folderWith('main-checkout', { '.git/config': '[remote "origin"]\n\turl = git@github.com:Jinkxed/orbit.git\n' })
    mkdirSync(join(repo, '.git', 'worktrees', 'slug'), { recursive: true })
    writeFileSync(join(repo, '.git', 'worktrees', 'slug', 'commondir'), '../..\n')
    const worktree = folderWith('slug', { '.git': `gitdir: ${join(repo, '.git', 'worktrees', 'slug')}\n` })
    expect(await folderNames(worktree)).toEqual(['slug', 'orbit'])
    const sub = folderWith('main-checkout/apps/web', {})
    expect(await folderNames(sub)).toEqual(['web', 'orbit'])
  })

  it('reads a folder once while Orbit runs', async () => {
    const f = folderWith('cached', { 'package.json': JSON.stringify({ name: 'first-name' }) })
    expect(await folderNames(f)).toEqual(['cached', 'first-name'])
    writeFileSync(join(f, 'package.json'), JSON.stringify({ name: 'second-name' }))
    expect(await folderNames(f)).toEqual(['cached', 'first-name'])
  })
})

describe('checkFolder', () => {
  let root: string
  let db: DatabaseSync
  const dirs: Record<string, string> = {}

  /** A run Orbit started in `folder` with `instruction` as its first message. */
  const run = (folder: string, instruction: string) =>
    createRun(db, { instruction, provider: 'claude', model: 'claude-opus-5-5', effort: 'high', permissionProfile: 'full', folder })

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orbit-folder-check-'))
    // The data root beside the folders, not around them: recent folders leave out everything inside it.
    process.env['ORBIT_HOME'] = join(root, 'data')
    db = openDb(dbPath())
    for (const h of FOLDERS) {
      const name = h.names[0]!
      dirs[name] = join(root, name)
      mkdirSync(dirs[name])
    }
    // Orbit's and Juniper's history is runs; the others' is outside sessions (title and first message).
    for (const s of ORBIT.sessions) run(dirs['orbit']!, s.split('\n')[1]!)
    for (const s of JUNIPER.sessions) run(dirs['juniper']!, s.split('\n')[1]!)
    let n = 0
    for (const h of [LEGAL, ORCHARD, BEACON]) {
      for (const s of h.sessions) {
        const [title, first] = s.split('\n')
        upsertExternalSession(db, { provider: 'codex', nativeRef: `ref-${n}`, folder: dirs[h.names[0]!]!, title: title!, firstMessage: first!, lastActivityAt: 1000 + n })
        n++
      }
    }
  })
  afterEach(() => {
    db.close()
    delete process.env['ORBIT_HOME']
    rmSync(root, { recursive: true, force: true })
  })

  it('reuses the unchanged profiles, invalidating only affected histories and grants', async () => {
    const calls = vi.spyOn(StatementSync.prototype, 'all')
    const histories = () => calls.mock.calls.filter(args => args.length === 2 && typeof args[0] === 'string' && args[0] === args[1])
    try {
      expect(await checkFolder(db, SCRATCH, '')).toBeNull()
      expect(await checkFolder(db, SCRATCH, 'can you please')).toBeNull()
      expect(calls).not.toHaveBeenCalled()
      expect(await checkFolder(db, SCRATCH, ORBIT_PROMPT)).toBe(dirs['orbit'])
      expect(histories()).toHaveLength(FOLDERS.length)
      calls.mockClear()
      expect(await checkFolder(db, SCRATCH, ORBIT_PROMPT)).toBe(dirs['orbit'])
      expect(histories()).toHaveLength(0)
      const changed = dirs['juniper']!
      db.prepare('UPDATE runs SET title = ? WHERE folder = ?').run('A revised title', changed)
      await checkFolder(db, SCRATCH, ORBIT_PROMPT)
      expect(histories()).toEqual([[changed, changed]])
      calls.mockClear()
      const target = dirs['legal']!
      const created = run(target, 'Edit the invoice')
      await checkFolder(db, SCRATCH, ORBIT_PROMPT)
      db.prepare('UPDATE external_sessions SET run_id = ? WHERE folder = ?').run(created.id, target)
      await checkFolder(db, SCRATCH, ORBIT_PROMPT)
      expect(histories()).toEqual([[target, target], [target, target]])
    } finally {
      calls.mockRestore()
    }
  })

  it.each([false, true])('keeps the next destination during filesystem checks with replacement %s', async replace => {
    const insert = db.prepare(`INSERT INTO runs(id, instruction, provider, folder, status, started_at)
      VALUES(?, 'Synthetic history', 'codex', ?, 'idle', ?)`)
    // Tied timestamps require the folder name to break the page boundary.
    for (let i = 0; i < 12; i++) insert.run('gone-' + i, join(root, 'missing-' + i), 3e12)
    insert.run('valid', dirs['orbit']!, 3e12)
    const pending = composerFolders(db)
    db.prepare('DELETE FROM runs WHERE id = ?').run('gone-0')
    if (replace) insert.run('new', dirs['legal']!, 4e12)
    const latest = recentFolders(db, 'background')
    expect(latest[0]).toBe(replace ? dirs['legal'] : dirs['orbit'])
    expect((await pending).map(row => row.folder)).toEqual(latest)
  })

  it('seeks past timestamp ties and never counts a destination twice during reconciliation', async () => {
    const insert = db.prepare(`INSERT INTO runs(id, instruction, provider, folder, status, started_at)
      VALUES(?, 'Synthetic history', 'codex', ?, 'idle', ?)`)
    const moved = join(root, 'a-moving')
    mkdirSync(moved)
    insert.run('moving', moved, 4e12)
    for (let i = 0; i < 15; i++) insert.run('gone-' + i, join(root, 'missing-' + i), 3e12)
    const read = StatementSync.prototype.all
    let firstPages = 0
    const calls = vi.spyOn(StatementSync.prototype, 'all').mockImplementation(function (this: StatementSync, ...args) {
      const rows = read.apply(this, args)
      if (this.sourceSQL.includes('FROM recent_folders WHERE activity IS NOT NULL ORDER BY')) {
        firstPages++
        db.prepare('UPDATE runs SET started_at = ? WHERE id = ?').run(firstPages === 1 ? 5e12 : 2e12, 'moving')
        refreshFolders(db)
      }
      return rows
    })
    try {
      const rows = await composerFolders(db)
      expect(firstPages).toBe(2)
      expect(rows.filter(row => row.folder === moved)).toHaveLength(1)
      const seek = calls.mock.contexts.map(s => (s as StatementSync).sourceSQL).find(sql => sql.includes('activity = ? AND folder > ?'))!
      const plan = db.prepare('EXPLAIN QUERY PLAN ' + seek).all(3e12, moved, 12)
      expect(plan.map(r => String(r.detail))).toContainEqual(expect.stringContaining('recent_activity (activity=? AND folder>?)'))
    } finally {
      calls.mockRestore()
    }
  })

  it('limits the picker and merges indexed histories without sorting all rows', async () => {
    const folders = Array.from({ length: 16 }, (_, i) => join(root, 'sample-' + i))
    const insert = db.prepare(`WITH RECURSIVE sample(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM sample WHERE i<219)
      INSERT INTO runs(id, instruction, provider, folder, status, started_at)
      SELECT ? || '-' || i, 'Synthetic history', 'codex', ?, 'idle', ? + i FROM sample`)
    transaction(db, () => {
      for (const [index, folder] of folders.entries()) {
        mkdirSync(folder)
        insert.run(index, folder, 3e12 + index * 1000)
      }
    })
    const calls = vi.spyOn(StatementSync.prototype, 'all')
    try {
      await checkFolder(db, SCRATCH, ORBIT_PROMPT)
      expect(calls.mock.results.map(r => r.value.length)).toEqual([12, ...Array(12).fill(200)])
      const history = calls.mock.contexts[1] as StatementSync
      const plan = db.prepare('EXPLAIN QUERY PLAN ' + history.sourceSQL).all(folders[0]!, folders[0]!)
      const steps = plan.map(row => String(row.detail)).join(' ')
      expect(steps).toContain('idx_run_activity')
      expect(steps).toContain('idx_external_unfiled_activity')
      expect(steps).not.toContain('TEMP B-TREE')
      calls.mockClear()
      await checkFolder(db, SCRATCH, ORBIT_PROMPT)
      expect(calls.mock.results.map(r => r.value.length)).toEqual([12])
    } finally {
      calls.mockRestore()
    }
    const newest = folders.reverse().slice(0, 12)
    expect(recentFolders(db, 'background')).toEqual(newest)
    const move = () => db.prepare('UPDATE runs SET folder = ? WHERE folder = ?').run(dirs['orbit']!, newest[0]!)
    expect(() => transaction(db, () => {
      move()
      throw new Error('abort')
    })).toThrow('abort')
    expect(recentFolders(db, 'background')).toEqual(newest)
    move()
    expect(recentFolders(db, 'background')).toEqual([dirs['orbit'], ...newest.slice(1)])
  })

  it('uses package names only while the folder is granted', async () => {
    const folder = dirs['juniper']!
    writeFileSync(join(folder, 'package.json'), JSON.stringify({ name: 'sample-package' }))
    try {
      setBackgroundAccess(path => path !== folder)
      expect(await folderNames(folder)).toEqual(['juniper'])
      setBackgroundAccess(() => true)
      expect(await folderNames(folder)).toEqual(['juniper', 'sample-package'])
      setBackgroundAccess(path => path !== folder)
      expect(await folderNames(folder)).toEqual(['juniper'])
    } finally {
      setBackgroundAccess(() => true)
    }
  })

  it('suggests the recent folder whose sessions the prompt matches', async () => {
    expect(await checkFolder(db, dirs['legal']!, ORBIT_PROMPT)).toBe(dirs['orbit'])
    expect(await checkFolder(db, dirs['orbit']!, 'review the DPA and the MSA against the playbook, then the RFP')).toBe(dirs['legal'])
    expect(await checkFolder(db, dirs['orbit']!, ORBIT_PROMPT)).toBeNull()
  })

  it('suggests nothing for a folder picked that is not recent: one just chosen in the dialog', async () => {
    const fresh = join(root, 'fresh')
    mkdirSync(fresh)
    expect(await checkFolder(db, fresh, ORBIT_PROMPT)).toBeNull()
  })

  it('suggests from Scratch', async () => {
    expect(await checkFolder(db, SCRATCH, ORBIT_PROMPT)).toBe(dirs['orbit'])
    expect(await checkFolder(db, SCRATCH, 'can you help me fix this bug')).toBeNull()
  })

  it('reads an outside session Orbit took over once, as its run, not as a session of its own', async () => {
    const receipts = join(root, 'receipts')
    mkdirSync(receipts)
    const first = run(receipts, 'Parse the scanned invoice totals in the parser')
    run(receipts, 'The invoice parser totals mismatch')
    // The first run was an outside session Orbit took over: its row points at the run.
    const { id } = upsertExternalSession(db, { provider: 'claude', nativeRef: 'taken', folder: receipts, title: 'Invoice parser', firstMessage: 'Parse the scanned invoice totals in the parser', lastActivityAt: 5000 })
    db.prepare('UPDATE external_sessions SET run_id = ? WHERE id = ?').run(first.id, id)
    const prompt = 'the scanned invoice parser totals mismatch'
    // Two sessions, fewer than MIN_SESSIONS: not suggested unless named. Read twice, it would be three and suggested.
    expect(await checkFolder(db, dirs['legal']!, prompt)).toBeNull()
    expect(await checkFolder(db, dirs['legal']!, `receipts: ${prompt}`)).toBe(receipts)
    // A third session of its own (an outside one Orbit never took over) does count.
    upsertExternalSession(db, { provider: 'claude', nativeRef: 'own', folder: receipts, title: 'Invoice totals', firstMessage: 'Totals of each invoice', lastActivityAt: 6000 })
    expect(await checkFolder(db, dirs['legal']!, prompt)).toBe(receipts)
  })
})
