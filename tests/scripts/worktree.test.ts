// @vitest-environment node
import { type ChildProcess, spawn } from 'node:child_process'
import { appendFileSync, closeSync, constants, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { releaseEntries } from '../../scripts/changeNotes.mjs'
import { mayUseSsh, pushEnv } from '../../scripts/pushEnv.mjs'
import { executable, interpreter } from '../fixtures/nodeLauncher'
import { killAll, waitUntil } from '../processes'
import { git, run } from './run'

vi.setConfig({ testTimeout: 90_000 }) // each case runs dozens of real git, lsof and ps processes, at up to a second each under load
const SCRIPT = resolve(__dirname, '../../scripts/worktree.mjs')

const dirs: string[] = []
/** Processes a test started, ended after it however it went. */
const started: ChildProcess[] = []
afterEach(async () => {
  await killAll(started.splice(0).flatMap((p) => (p.pid ? [p.pid] : [])))
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** A repo on main with one commit, the shape of the Orbit main checkout. */
async function repo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'worktree-test-')))
  dirs.push(root)
  await git(root, 'init', '-q', '-b', 'main')
  // The script's own commits read this repository's config, not -c flags: an identity, and no signing, so a machine with
  // commit.gpgsign set globally still commits (as `git config` writes it).
  appendFileSync(join(root, '.git', 'config'), '[user]\n\temail = test@example.com\n\tname = Test\n[commit]\n\tgpgsign = false\n')
  writeFileSync(join(root, 'a.txt'), 'a\n')
  writeFileSync(join(root, '.gitignore'), 'node_modules\n') // as Orbit's: matches a dir or a symlink
  await git(root, 'add', '.')
  await git(root, 'commit', '-q', '-m', 'init')
  return root
}

/** `new` minus the pnpm install, so the test stays offline and fast. */
async function worktree(root: string, slug: string) {
  const path = join(root, '.claude', 'worktrees', slug)
  await git(root, 'worktree', 'add', '-q', path, '-b', `claude/${slug}`, 'main')
  symlinkSync(tmpdir(), join(path, 'node_modules')) // the symlinked form, the one `node_modules/` failed to ignore
  return path
}

async function commit(cwd: string, file: string) {
  writeFileSync(join(cwd, file), `${file}\n`)
  await git(cwd, 'add', file)
  await git(cwd, 'commit', '-q', '-m', `add ${file}`)
}

const script = (cwd: string, ...args: string[]) => scriptWith({}, cwd, ...args)
/** Runs the script, without blocking the worker (run). */
const scriptWith = async (env: NodeJS.ProcessEnv, cwd: string, ...args: string[]) => {
  const r = await run('node', [SCRIPT, ...args], { cwd, env: { ...process.env, ...env } })
  return { code: r.status, out: r.stdout + r.stderr }
}
/** Where ship keeps its lock on main in `root`'s repo: a file it holds an flock on. */
const mainLock = (root: string) => join(root, '.git', 'orbit-main-mutex')
/** The flags ship opens its lock with (0x20: macOS's O_EXLOCK), as an expression for the scripts the tests start too. */
const LOCK_FLAGS = 'constants.O_RDWR | constants.O_CREAT | 0x20'
/** Takes the lock on main as ship does, without waiting: its fd, or throws EAGAIN while it is held. */
const takeMainLock = (root: string) => openSync(mainLock(root), constants.O_RDWR | constants.O_CREAT | 0x20 | constants.O_NONBLOCK)
/** Whether the lock on main is free now: taken and let go at once. */
const mainLockFree = (root: string) => {
  try {
    closeSync(takeMainLock(root))
    return true
  } catch {
    return false
  }
}
const branches = async (root: string) => (await git(root, 'branch', '--format=%(refname:short)')).split('\n')

const PUBLIC_AUTHOR = 'Chad Upton <6853614+Jinkxed@users.noreply.github.com>'

/** An empty bare repo added as `root`'s origin, standing in for GitHub. */
async function bareOrigin(root: string) {
  const origin = realpathSync(mkdtempSync(join(tmpdir(), 'worktree-origin-')))
  dirs.push(origin)
  await git(origin, 'init', '-q', '--bare', '-b', 'main')
  await git(root, 'remote', 'add', 'origin', origin)
  return origin
}
/** git in a bare repo, named with --git-dir so a safe.bareRepository=explicit config still allows it. */
const bare = (origin: string, ...args: string[]) => git(origin, '--git-dir', origin, ...args)
const field = (origin: string, rev: string, format: string) => bare(origin, 'log', '-1', `--format=${format}`, rev)
const parents = async (origin: string, rev: string) => (await bare(origin, 'rev-list', '--parents', '-n', '1', rev)).split(' ').slice(1)
/** Whether the bare repo holds the object at all, reachable or not. */
const hasObject = async (origin: string, sha: string) => (await run('git', ['--git-dir', origin, 'cat-file', '-e', sha])).status === 0

describe('worktree ship', () => {
  it('merges --no-ff into main, then removes the worktree and branch', async () => {
    const root = await repo()
    const path = await worktree(root, 'feat')
    await commit(path, 'b.txt')

    const r = await script(path, 'ship', 'feat', 'adds b')

    expect(r.code).toBe(0)
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('Merge claude/feat: adds b')
    expect(await git(root, 'rev-list', '--count', 'HEAD^2..HEAD')).toBe('1') // a real merge commit, not a fast-forward
    expect(existsSync(join(root, 'b.txt'))).toBe(true)
    expect(existsSync(path)).toBe(false)
    expect(await branches(root)).toEqual(['main'])
  })

  it('waits while another ship holds the lock, then checks main as that ship left it', async () => {
    const root = await repo()
    const path = await worktree(root, 'feat')
    await commit(path, 'b.txt')
    let held: number | null = takeMainLock(root) // another ship, between its check and its merge
    const letGo = () => {
      if (held !== null) closeSync(held)
      held = null
    }
    let code: number | null
    let out = ''
    try {
      writeFileSync(mainLock(root), '4242')
      const ship = spawn(process.execPath, [SCRIPT, 'ship', 'feat', 'adds b'], { cwd: path })
      started.push(ship)
      ship.stdout.on('data', (d) => (out += d))
      ship.stderr.on('data', (d) => (out += d))
      const exited = new Promise<number | null>((done) => ship.on('exit', done))
      await waitUntil(() => expect(out).toContain('waiting for the ship or publish running as pid 4242 to finish'), exited)
      // The other ship merges and lets go: this one must see main moved, never merge past it.
      await commit(root, 'c.txt')
      letGo()
      code = await exited
    } finally {
      letGo() // however the test went
    }

    expect(code).toBe(1)
    expect(out).toContain('main has moved')
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('add c.txt')
    expect(existsSync(path)).toBe(true)
    expect(mainLockFree(root)).toBe(true)
  })

  it('a lock whose ship was killed holding it (SIGKILL: no exit code ran) never blocks the next ship', async () => {
    const root = await repo()
    const path = await worktree(root, 'feat')
    await commit(path, 'b.txt')
    const lock = JSON.stringify(mainLock(root))
    const holder = spawn(process.execPath, ['-e', `const { openSync, constants } = require('fs'); openSync(${lock}, ${LOCK_FLAGS}); console.log('held'); setInterval(() => {}, 1000)`])
    started.push(holder)
    let said = ''
    holder.stdout.on('data', (d) => (said += d))
    const holderExited = new Promise((done) => holder.on('exit', done))
    await waitUntil(() => expect(said).toContain('held'), holderExited)
    expect(mainLockFree(root)).toBe(false)
    holder.kill('SIGKILL')
    await holderExited

    const r = await script(path, 'ship', 'feat', 'adds b')

    expect(r.code).toBe(0)
    expect(r.out).not.toContain('waiting for the ship')
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('Merge claude/feat: adds b')
    expect(mainLockFree(root)).toBe(true)
  })

  it('refuses to publish on top of an origin that holds local history, and still finishes the ship', async () => {
    const root = await repo()
    const origin = await bareOrigin(root)
    await git(root, 'push', '-q', 'origin', 'main') // origin's main is the private history, as before the repo went public
    const before = await bare(origin, 'rev-parse', 'main')
    const path = await worktree(root, 'feat')
    await commit(path, 'b.txt')

    const r = await script(path, 'ship', 'feat', 'adds b')

    expect(r.code).toBe(0)
    expect(r.out).toContain('is part of local main')
    expect(await bare(origin, 'rev-parse', 'main')).toBe(before)
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('Merge claude/feat: adds b')
    expect(existsSync(path)).toBe(false)
  })

  it('shell-quotes the retry command it prints when publishing fails', async () => {
    const root = await repo()
    await git(root, 'remote', 'add', 'origin', join(root, '.no-such-origin'))
    const path = await worktree(root, 'feat')
    await commit(path, 'b.txt')

    const r = await script(path, 'ship', 'feat', `fix "Send" $(touch x) it's`)

    expect(r.out).toContain(`publish 'fix "Send" $(touch x) it'\\''s'`)
  })

  /** A folder of the test's own in the temp folder, removed after it. */
  // Never a fixed or time-stamped name in the shared temp folder itself: other sessions run this suite at the same time on
  // the same machine, and such names (once release-<ms>.log) let one run's files land in, or its cleanup remove, another's.
  function ownDir(prefix: string) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
    dirs.push(dir)
    return dir
  }

  it('holds the lock through its publish, so no other ship merges under it, and lets go after', async () => {
    const root = await repo()
    await bareOrigin(root)
    // A pre-push hook, run by the publish's push, tries to take the lock as the next ship would, without waiting: it
    // must be held. The hook's text is the same every run (paths come in its environment), so macOS scans it once.
    const seen = join(ownDir('worktree-lock-seen-'), 'seen')
    const hook = executable(
      'pre-push',
      `#!${interpreter()}
const { appendFileSync, constants, openSync } = require('node:fs')
try { openSync(process.env.LOCK_PROBE, ${LOCK_FLAGS} | constants.O_NONBLOCK); appendFileSync(process.env.LOCK_SEEN, 'free') } catch (e) { appendFileSync(process.env.LOCK_SEEN, e.code) }
`,
    )
    await git(root, 'config', 'core.hooksPath', dirname(hook))
    const path = await worktree(root, 'feat')
    await commit(path, 'b.txt')

    const r = await scriptWith({ LOCK_PROBE: mainLock(root), LOCK_SEEN: seen }, path, 'ship', 'feat', 'adds b')

    expect(r.code).toBe(0)
    expect(readFileSync(seen, 'utf8')).toBe('EAGAIN')
    expect(mainLockFree(root)).toBe(true)
  })

  it('publishes the first ship to an empty origin as one root commit of main, never the local history', async () => {
    const root = await repo()
    const origin = await bareOrigin(root)
    const path = await worktree(root, 'feat')
    await commit(path, 'b.txt')
    const localOnly = await git(path, 'rev-parse', 'HEAD')

    const r = await script(path, 'ship', 'feat', 'adds b')

    expect(r.code).toBe(0)
    expect(r.out).toContain('(its first commit): adds b')
    expect(await bare(origin, 'rev-list', '--count', 'main')).toBe('1')
    expect(await parents(origin, 'main')).toEqual([])
    expect(await bare(origin, 'rev-parse', 'main^{tree}')).toBe(await git(root, 'rev-parse', 'main^{tree}'))
    expect(await field(origin, 'main', '%s')).toBe('adds b')
    expect(await field(origin, 'main', '%an <%ae>')).toBe(PUBLIC_AUTHOR)
    expect(await field(origin, 'main', '%cn <%ce>')).toBe(PUBLIC_AUTHOR)
    for (const sha of [localOnly, await git(root, 'rev-parse', 'main'), await git(root, 'rev-parse', 'main^1')]) expect(await hasObject(origin, sha)).toBe(false)
    expect(await git(root, 'rev-parse', 'refs/remotes/origin/main')).toBe(await bare(origin, 'rev-parse', 'main'))
  })

  it("publishes each later ship as one commit on origin's main, by ORBIT_PUBLIC_AUTHOR when set", async () => {
    const root = await repo()
    const origin = await bareOrigin(root)
    const first = await worktree(root, 'first')
    await commit(first, 'b.txt')
    expect((await script(first, 'ship', 'first', 'adds b')).code).toBe(0)
    const published = await bare(origin, 'rev-parse', 'main')
    const second = await worktree(root, 'second')
    await commit(second, 'c.txt')
    await commit(second, 'd.txt')
    const localOnly = await git(second, 'rev-parse', 'HEAD~1')

    const r = await scriptWith({ ORBIT_PUBLIC_AUTHOR: 'Someone Else <se@example.com>' }, second, 'ship', 'second', 'adds c and d')

    expect(r.code).toBe(0)
    expect(r.out).toContain('published main to origin as')
    expect(await bare(origin, 'rev-list', '--count', 'main')).toBe('2')
    expect(await parents(origin, 'main')).toEqual([published])
    expect(await bare(origin, 'rev-parse', 'main^{tree}')).toBe(await git(root, 'rev-parse', 'main^{tree}'))
    expect(await field(origin, 'main', '%s')).toBe('adds c and d')
    expect(await field(origin, 'main', '%an <%ae> %cn <%ce>')).toBe('Someone Else <se@example.com> Someone Else <se@example.com>')
    expect(await hasObject(origin, localOnly)).toBe(false)
  })

  it("pushes nothing when the ship leaves main's tree as origin already has it", async () => {
    const root = await repo()
    const origin = await bareOrigin(root)
    const first = await worktree(root, 'first')
    await commit(first, 'b.txt')
    expect((await script(first, 'ship', 'first', 'adds b')).code).toBe(0)
    const published = await bare(origin, 'rev-parse', 'main')
    const undo = await worktree(root, 'undo')
    await commit(undo, 'tmp.txt')
    await git(undo, 'rm', '-q', 'tmp.txt')
    await git(undo, 'commit', '-q', '-m', 'remove tmp.txt')

    const r = await script(undo, 'ship', 'undo', 'adds and removes tmp')

    expect(r.code).toBe(0)
    expect(r.out).toContain("origin's main already has main's tree: nothing to publish")
    expect(await bare(origin, 'rev-parse', 'main')).toBe(published)
    expect(existsSync(undo)).toBe(false)
  })

  it('refuses before merging when ORBIT_PUBLIC_AUTHOR is malformed', async () => {
    const root = await repo()
    await bareOrigin(root)
    const path = await worktree(root, 'feat')
    await commit(path, 'b.txt')

    const r = await scriptWith({ ORBIT_PUBLIC_AUTHOR: 'no email here' }, path, 'ship', 'feat', 'adds b')

    expect(r.code).toBe(1)
    expect(r.out).toContain('ORBIT_PUBLIC_AUTHOR must look like "Name <email>"')
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('init')
  })

  it('still finishes the ship when the push to origin fails, and says so', async () => {
    const root = await repo()
    await git(root, 'remote', 'add', 'origin', join(root, '.no-such-origin'))
    const path = await worktree(root, 'feat')
    await commit(path, 'b.txt')

    const r = await script(path, 'ship', 'feat', 'adds b')

    expect(r.code).toBe(0)
    expect(r.out).toContain("publishing to origin failed: the next ship publishes this change too, or run `node scripts/worktree.mjs publish 'adds b'`")
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('Merge claude/feat: adds b')
    expect(existsSync(path)).toBe(false)
    expect(await branches(root)).toEqual(['main'])
  })

  it('stops a push that never answers (a prompt nobody sees, a dead network) and still finishes the ship', async () => {
    const root = await repo()
    // An origin that accepts the connection and then says nothing, as a hung remote does.
    const hang = join(root, 'hang.sh')
    writeFileSync(hang, '#!/bin/sh\nexec sleep 30 2>/dev/null\n', { mode: 0o755 })
    await git(root, 'config', 'protocol.ext.allow', 'always')
    await git(root, 'remote', 'add', 'origin', `ext::${hang}`)
    const path = await worktree(root, 'feat')
    await commit(path, 'b.txt')

    const r = await scriptWith({ WORKTREE_PUSH_TIMEOUT_MS: '2000' }, path, 'ship', 'feat', 'adds b')

    expect(r.code).toBe(0)
    // The deadline stopped the hung push (its own message says so), rather than the remote's 30 s sleep ending it.
    expect(r.out).toContain('git ls-remote gave no answer within 2s, so it was stopped')
    expect(r.out).toContain('publishing to origin failed')
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('Merge claude/feat: adds b')
    expect(existsSync(path)).toBe(false)
    expect(await branches(root)).toEqual(['main'])
  })

  it('refuses when main has moved, and leaves everything in place', async () => {
    const root = await repo()
    const path = await worktree(root, 'feat')
    await commit(path, 'b.txt')
    await commit(root, 'c.txt')

    const r = await script(path, 'ship', 'feat', 'adds b')

    expect(r.code).toBe(1)
    expect(r.out).toContain('main has moved')
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('add c.txt')
    expect(existsSync(path)).toBe(true)
    // Its refusal left the lock it held for the check free: the next ship does not wait on it.
    expect(mainLockFree(root)).toBe(true)
  })

  it('refuses with uncommitted changes, before merging anything', async () => {
    const root = await repo()
    const path = await worktree(root, 'feat')
    await commit(path, 'b.txt')
    writeFileSync(join(path, 'wip.txt'), 'wip\n')

    const r = await script(path, 'ship', 'feat', 'adds b')

    expect(r.code).toBe(1)
    expect(r.out).toContain('?? wip.txt')
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('init')
  })

  it('refuses while a process still runs inside the worktree, like a forgotten dev server', async () => {
    const root = await repo()
    const path = await worktree(root, 'feat')
    await commit(path, 'b.txt')
    const server = spawn('sleep', ['30'], { cwd: path })
    try {
      const r = await script(root, 'ship', 'feat', 'adds b')

      expect(r.code).toBe(1)
      expect(r.out).toContain(`in use by pid ${server.pid}`)
      expect(await git(root, 'log', '-1', '--format=%s')).toBe('init')
    } finally {
      server.kill()
    }
  })

  it("refuses cleanly when the main checkout's uncommitted edits are in the way, and leaves them intact", async () => {
    const root = await repo()
    const path = await worktree(root, 'feat')
    writeFileSync(join(path, 'a.txt'), 'branch edit\n')
    await git(path, 'commit', '-q', '-am', 'edit a')
    writeFileSync(join(root, 'a.txt'), "another session's edit\n")

    const r = await script(root, 'ship', 'feat', 'edits a')

    expect(r.code).toBe(1)
    expect(r.out).toContain('git refused to merge')
    expect(r.out).not.toContain('    at ') // a message, not a stack trace
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe("another session's edit\n")
    expect(existsSync(path)).toBe(true)
  })

  it('refuses a summary that cannot be a release note, before touching main, saying how to write one', async () => {
    const root = await repo()
    const origin = await bareOrigin(root)
    const path = await worktree(root, 'feat')
    await commit(path, 'b.txt')

    for (const [summary, why] of [
      ['x'.repeat(201), 'it is 201 characters, over 200'],
      ['Adds b. Adds c. Adds d.', 'it is 3 sentences, over two'],
      ['Adds b \u2014 and c', 'it has an em dash'],
    ]) {
      const r = await script(path, 'ship', 'feat', summary!)
      expect(r.code).toBe(1)
      expect(r.out).toContain(why)
      expect(r.out).toContain('the summary is the release note people using Orbit read')
    }
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('init')
    expect(existsSync(path)).toBe(true)
    expect(await bare(origin, 'rev-list', '--all')).toBe('')
  })

  it('--internal ends the merge and the public commit with a Release-note: none paragraph', async () => {
    const root = await repo()
    const origin = await bareOrigin(root)
    const path = await worktree(root, 'feat')
    await commit(path, 'b.txt')

    const r = await script(path, 'ship', 'feat', '--internal', 'Tests wait on the process')

    expect(r.code).toBe(0)
    expect(r.out).toContain('(its first commit): Tests wait on the process (internal: no release note)')
    expect(await field(origin, 'main', '%B')).toBe('Tests wait on the process\n\nRelease-note: none')
    expect(await git(root, 'log', '-1', '--format=%B')).toBe('Merge claude/feat: Tests wait on the process\n\nRelease-note: none')
    expect(existsSync(path)).toBe(false)
  })

  it("keeps a user's merge.log out of the merge and the public commit, so --internal stays internal", async () => {
    const root = await repo()
    appendFileSync(join(root, '.git', 'config'), '[merge]\n\tlog = true\n')
    const origin = await bareOrigin(root)
    const path = await worktree(root, 'feat')
    await commit(path, 'b.txt')

    const r = await script(path, 'ship', 'feat', '--internal', 'Tests wait on the process')

    expect(r.code).toBe(0)
    expect(await git(root, 'log', '-1', '--format=%B')).toBe('Merge claude/feat: Tests wait on the process\n\nRelease-note: none')
    expect(await field(origin, 'main', '%B')).toBe('Tests wait on the process\n\nRelease-note: none')
  })

  it('replays every ship since the last publish, though a revert gave one of them the tree origin already has', async () => {
    const root = await repo()
    const origin = await bareOrigin(root)
    const first = await worktree(root, 'first')
    await commit(first, 'b.txt')
    expect((await script(first, 'ship', 'first', 'adds b')).code).toBe(0)
    const published = await bare(origin, 'rev-parse', 'main')
    const treeA = await bare(origin, 'rev-parse', 'main^{tree}')
    // Offline: a ship to tree B, a ship that reverts it to tree A, then one to tree C once origin is back.
    await git(root, 'remote', 'set-url', 'origin', join(root, '.no-such-origin'))
    const add = await worktree(root, 'add')
    await commit(add, 'x.txt')
    expect((await script(add, 'ship', 'add', 'Adds x.')).out).toContain('publishing to origin failed')
    const revert = await worktree(root, 'revert')
    await git(revert, 'rm', '-q', 'x.txt')
    await git(revert, 'commit', '-q', '-m', 'remove x.txt')
    expect((await script(revert, 'ship', 'revert', 'Takes x out again.')).out).toContain('publishing to origin failed')
    expect(await git(root, 'rev-parse', 'main^{tree}')).toBe(treeA)
    await git(root, 'remote', 'set-url', 'origin', origin)
    const last = await worktree(root, 'last')
    await commit(last, 'c.txt')

    const r = await script(last, 'ship', 'last', 'Adds c.')

    expect(r.code).toBe(0)
    expect(r.out).not.toContain('refs/orbit/published')
    expect(await bare(origin, 'log', '--format=%B', `${published}..main`)).toBe('Adds c.\n\nTakes x out again.\n\nAdds x.')
    expect(await bare(origin, 'rev-parse', 'main~1^{tree}')).toBe(treeA)
    expect(await git(root, 'rev-parse', 'refs/orbit/published')).toBe(await git(root, 'rev-parse', 'main'))
  })

  it('finds what to publish by origin\'s tree, saying so, when refs/orbit/published is missing', async () => {
    const root = await repo()
    const origin = await bareOrigin(root)
    const first = await worktree(root, 'first')
    await commit(first, 'b.txt')
    expect((await script(first, 'ship', 'first', 'adds b')).code).toBe(0)
    await git(root, 'update-ref', '-d', 'refs/orbit/published')
    const second = await worktree(root, 'second')
    await commit(second, 'c.txt')

    const r = await script(second, 'ship', 'second', 'adds c')

    expect(r.code).toBe(0)
    expect(r.out).toContain("there is no refs/orbit/published yet, so the ships after")
    expect(await field(origin, 'main', '%B')).toBe('adds c')
    expect(await bare(origin, 'rev-list', '--count', 'main')).toBe('2')
  })

  it('publishes a ship whose publish failed with the next one, each as its own public commit with its own note', async () => {
    const root = await repo()
    const origin = await bareOrigin(root)
    const first = await worktree(root, 'first')
    await commit(first, 'b.txt')
    expect((await script(first, 'ship', 'first', 'adds b')).code).toBe(0)
    const published = await bare(origin, 'rev-parse', 'main')
    // A's publish fails (origin unreachable), so its merge is on main but not on origin.
    await git(root, 'remote', 'set-url', 'origin', join(root, '.no-such-origin'))
    const a = await worktree(root, 'a')
    await commit(a, 'c.txt')
    const failed = await script(a, 'ship', 'a', 'You can widen a thread.')
    expect(failed.code).toBe(0)
    expect(failed.out).toContain('publishing to origin failed')
    const treeA = await git(root, 'rev-parse', 'main^{tree}')
    await git(root, 'remote', 'set-url', 'origin', origin)
    const b = await worktree(root, 'b')
    await commit(b, 'd.txt')

    const r = await script(b, 'ship', 'b', '--internal', 'Tests wait on the process')

    expect(r.code).toBe(0)
    expect(r.out).toContain(': You can widen a thread.\n')
    expect(r.out).toContain(': Tests wait on the process (internal: no release note)')
    expect(await bare(origin, 'rev-list', '--count', 'main')).toBe('3')
    expect(await parents(origin, 'main~1')).toEqual([published])
    expect(await field(origin, 'main~1', '%B')).toBe('You can widen a thread.')
    expect(await bare(origin, 'rev-parse', 'main~1^{tree}')).toBe(treeA)
    expect(await field(origin, 'main', '%B')).toBe('Tests wait on the process\n\nRelease-note: none')
    expect(await bare(origin, 'rev-parse', 'main^{tree}')).toBe(await git(root, 'rev-parse', 'main^{tree}'))
    // The release notes then have A's note, and leave B out.
    const end = await git(root, 'rev-parse', 'refs/remotes/origin/main')
    expect(releaseEntries({ end, tag: 'v0.1.0', version: '0.1.0', released: null, rewrites: {}, cwd: root }).at(-1)?.notes).toEqual(['adds b', 'You can widen a thread.'])
  })

  it('replays no commit, so no note, for a ship that changed nothing after a failed publish', async () => {
    const root = await repo()
    const origin = await bareOrigin(root)
    const first = await worktree(root, 'first')
    await commit(first, 'b.txt')
    expect((await script(first, 'ship', 'first', 'adds b')).code).toBe(0)
    const published = await bare(origin, 'rev-parse', 'main')
    await git(root, 'remote', 'set-url', 'origin', join(root, '.no-such-origin'))
    const a = await worktree(root, 'a')
    await commit(a, 'c.txt')
    expect((await script(a, 'ship', 'a', 'You can widen a thread.')).out).toContain('publishing to origin failed')
    await git(root, 'remote', 'set-url', 'origin', origin)
    // A --no-ff merge of a branch that changed nothing: main's tree stays A's.
    const noop = await worktree(root, 'noop')
    await git(noop, 'commit', '-q', '--allow-empty', '-m', 'nothing')

    const r = await script(noop, 'ship', 'noop', 'You can do nothing new.')

    expect(r.code).toBe(0)
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('Merge claude/noop: You can do nothing new.')
    expect(r.out).toContain(': You can widen a thread.\n')
    expect(r.out).not.toMatch(/published main to origin as \w+: You can do nothing new/)
    expect(await bare(origin, 'rev-list', '--count', 'main')).toBe('2')
    expect(await parents(origin, 'main')).toEqual([published])
    expect(await field(origin, 'main', '%B')).toBe('You can widen a thread.')
    expect(await bare(origin, 'rev-parse', 'main^{tree}')).toBe(await git(root, 'rev-parse', 'main^{tree}'))
    expect(await git(root, 'rev-parse', 'refs/orbit/published')).toBe(await git(root, 'rev-parse', 'main'))
  })

  it('publishes main as one commit, saying so, when no commit on main has the tree origin has', async () => {
    const root = await repo()
    const origin = await bareOrigin(root)
    // origin's main was made elsewhere, with a tree local main never had.
    const elsewhere = await repo()
    await commit(elsewhere, 'e.txt')
    await git(elsewhere, 'remote', 'add', 'origin', origin)
    await git(elsewhere, 'push', '-q', 'origin', 'main')
    const theirs = await bare(origin, 'rev-parse', 'main')
    const path = await worktree(root, 'feat')
    await commit(path, 'b.txt')

    const r = await script(path, 'ship', 'feat', 'adds b')

    expect(r.code).toBe(0)
    expect(r.out).toContain("no commit on main's first-parent line has origin's tree, so main goes out as one commit: adds b")
    expect(await parents(origin, 'main')).toEqual([theirs])
    expect(await field(origin, 'main', '%B')).toBe('adds b')
    expect(await bare(origin, 'rev-parse', 'main^{tree}')).toBe(await git(root, 'rev-parse', 'main^{tree}'))
  })

  it('names --internal in the retry command it prints when publishing an internal ship fails', async () => {
    const root = await repo()
    await git(root, 'remote', 'add', 'origin', join(root, '.no-such-origin'))
    const path = await worktree(root, 'feat')
    await commit(path, 'b.txt')

    const r = await script(path, 'ship', '--internal', 'feat', 'adds b')

    expect(r.code).toBe(0)
    expect(r.out).toContain("run `node scripts/worktree.mjs publish --internal 'adds b'` from the main checkout")
  })

  it('refuses a branch with nothing to ship', async () => {
    const root = await repo()
    await worktree(root, 'empty')

    const r = await script(root, 'ship', 'empty', 'nothing')

    expect(r.code).toBe(1)
    expect(r.out).toContain('no commits beyond main')
  })
})

describe('worktree clean', () => {
  it('removes merged worktrees and branches, and keeps fresh, unmerged and dirty ones', async () => {
    const root = await repo()
    const merged = await worktree(root, 'merged')
    await commit(merged, 'm.txt')
    await git(root, 'merge', '-q', '--no-ff', 'claude/merged', '-m', 'Merge claude/merged')
    const fresh = await worktree(root, 'fresh') // created a moment ago, no commits: someone's new work
    const unmerged = await worktree(root, 'unmerged')
    await commit(unmerged, 'u.txt')
    const dirty = await worktree(root, 'dirty')
    await commit(dirty, 'd.txt')
    await git(root, 'merge', '-q', '--no-ff', 'claude/dirty', '-m', 'Merge claude/dirty')
    writeFileSync(join(dirty, 'wip.txt'), 'wip\n')
    await git(root, 'branch', 'claude/stray', 'claude/merged') // a merged ref left behind with no worktree

    const r = await script(root, 'clean')

    expect(r.code).toBe(0)
    expect(existsSync(merged)).toBe(false)
    expect(existsSync(fresh)).toBe(true)
    expect(existsSync(unmerged)).toBe(true)
    expect(existsSync(dirty)).toBe(true)
    expect(r.out).toContain('kept claude/dirty')
    expect((await branches(root)).sort()).toEqual(['claude/dirty', 'claude/fresh', 'claude/unmerged', 'main'])
  })

  it('sweeps a merged worktree whose directory was deleted by hand, and keeps going past a failure', async () => {
    const root = await repo()
    const gone = await worktree(root, 'gone')
    await commit(gone, 'g.txt')
    await git(root, 'merge', '-q', '--no-ff', 'claude/gone', '-m', 'Merge claude/gone')
    rmSync(gone, { recursive: true, force: true })
    await git(root, 'checkout', '-q', '-b', 'claude/a-held') // sorts before gone; checked out in the main checkout, so -d fails
    await commit(root, 'h.txt')
    await git(root, 'checkout', '-q', 'main')
    await git(root, 'merge', '-q', '--no-ff', 'claude/a-held', '-m', 'Merge claude/a-held')
    await git(root, 'checkout', '-q', 'claude/a-held')

    const r = await script(root, 'clean')

    expect(r.code).toBe(0)
    expect(r.out).toContain('removed claude/gone')
    expect(r.out).toContain('kept claude/a-held')
    expect((await branches(root)).sort()).toEqual(['claude/a-held', 'main'])
  })
})

describe('worktree publish', () => {
  it("fetches origin's main when this clone lacks it, and builds on it", async () => {
    const root = await repo()
    const origin = await bareOrigin(root)
    // Published from elsewhere (another machine's clone), so root has never seen that commit.
    const elsewhere = await repo()
    await commit(elsewhere, 'e.txt')
    await git(elsewhere, 'remote', 'add', 'origin', origin)
    await git(elsewhere, 'push', '-q', 'origin', 'main')
    const theirs = await bare(origin, 'rev-parse', 'main')
    expect(await hasObject(join(root, '.git'), theirs)).toBe(false)

    const r = await script(root, 'publish', 'from root')

    expect(r.code).toBe(0)
    expect(r.out).toContain('published main to origin as')
    expect(await parents(origin, 'main')).toEqual([theirs])
    expect(await bare(origin, 'rev-parse', 'main^{tree}')).toBe(await git(root, 'rev-parse', 'main^{tree}'))
    expect(await field(origin, 'main', '%s|%an <%ae>|%cn <%ce>')).toBe(`from root|${PUBLIC_AUTHOR}|${PUBLIC_AUTHOR}`)
    expect(await git(root, 'rev-parse', 'refs/remotes/origin/main')).toBe(await bare(origin, 'rev-parse', 'main'))
  })

  it('refuses a summary that cannot be a release note, and adds the trailer with --internal', async () => {
    const root = await repo()
    const origin = await bareOrigin(root)

    const refused = await script(root, 'publish', 'One. Two. Three.')
    expect(refused.code).toBe(1)
    expect(refused.out).toContain('it is 3 sentences, over two')
    expect(await bare(origin, 'rev-list', '--all')).toBe('')

    const r = await script(root, 'publish', '--internal', 'Tooling only')
    expect(r.code).toBe(0)
    expect(await field(origin, 'main', '%B')).toBe('Tooling only\n\nRelease-note: none')
  })
})

describe('the push environment', () => {
  it('puts ssh in batch mode for every origin but http(s):// and file:// ones', () => {
    const viaSsh = ['git@github.com:Jinkxed/orbit.git', 'github.com:Jinkxed/orbit.git', 'gh-work:Jinkxed/orbit', 'ssh://git@github.com/Jinkxed/orbit.git', 'git+ssh://git@github.com/Jinkxed/orbit.git']
    for (const url of viaSsh) {
      expect(mayUseSsh(url)).toBe(true)
      expect(pushEnv(url, {})).toEqual({ GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' })
    }
    for (const url of ['https://github.com/Jinkxed/orbit.git', 'http://example.com/orbit.git', 'HTTPS://github.com/Jinkxed/orbit', 'file:///tmp/orbit.git']) {
      expect(mayUseSsh(url)).toBe(false)
      expect(pushEnv(url, {})).toEqual({ GIT_TERMINAL_PROMPT: '0' })
    }
  })

  it('keeps a GIT_SSH_COMMAND already set', () => {
    expect(pushEnv('gh-work:Jinkxed/orbit', { GIT_SSH_COMMAND: 'ssh -i ~/.ssh/work' }).GIT_SSH_COMMAND).toBe('ssh -i ~/.ssh/work')
  })
})
