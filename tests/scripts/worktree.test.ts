// @vitest-environment node
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mayUseSsh, pushEnv } from '../../scripts/pushEnv.mjs'

vi.setConfig({ testTimeout: 90_000 }) // each case runs dozens of real git, lsof and ps processes, at up to a second each under load
const SCRIPT = resolve(__dirname, '../../scripts/worktree.mjs')

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

/** A repo on main with one commit, the shape of the Orbit main checkout. */
function repo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'worktree-test-')))
  dirs.push(root)
  git(root, 'init', '-q', '-b', 'main')
  git(root, 'config', 'user.email', 'test@example.com')
  git(root, 'config', 'user.name', 'Test')
  writeFileSync(join(root, 'a.txt'), 'a\n')
  writeFileSync(join(root, '.gitignore'), 'node_modules\n') // as Orbit's: matches a dir or a symlink
  git(root, 'add', '.')
  git(root, 'commit', '-q', '-m', 'init')
  return root
}

/** `new` minus the pnpm install, so the test stays offline and fast. */
function worktree(root: string, slug: string) {
  const path = join(root, '.claude', 'worktrees', slug)
  git(root, 'worktree', 'add', '-q', path, '-b', `claude/${slug}`, 'main')
  symlinkSync(tmpdir(), join(path, 'node_modules')) // the symlinked form, the one `node_modules/` failed to ignore
  return path
}

function commit(cwd: string, file: string) {
  writeFileSync(join(cwd, file), `${file}\n`)
  git(cwd, 'add', file)
  git(cwd, 'commit', '-q', '-m', `add ${file}`)
}

const script = (cwd: string, ...args: string[]) => scriptWith({}, cwd, ...args)
/**
 * Runs the script without blocking: a file of synchronous cases runs past a minute under load, and a worker that never
 * yields that long misses Vitest's 60s RPC deadline ("Timeout calling onTaskUpdate") though every case passes.
 */
const scriptWith = (env: NodeJS.ProcessEnv, cwd: string, ...args: string[]) =>
  new Promise<{ code: number | null; out: string }>((done, fail) => {
    const child = spawn('node', [SCRIPT, ...args], { cwd, env: { ...process.env, ...env } })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d))
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d))
    child.on('error', fail)
    child.on('close', (code) => done({ code, out: stdout + stderr }))
  })
const branches = (root: string) => git(root, 'branch', '--format=%(refname:short)').split('\n')

const PUBLIC_AUTHOR = 'Chad Upton <6853614+Jinkxed@users.noreply.github.com>'

/** An empty bare repo added as `root`'s origin, standing in for GitHub. */
function bareOrigin(root: string) {
  const origin = realpathSync(mkdtempSync(join(tmpdir(), 'worktree-origin-')))
  dirs.push(origin)
  git(origin, 'init', '-q', '--bare', '-b', 'main')
  git(root, 'remote', 'add', 'origin', origin)
  return origin
}
/** git in a bare repo, named with --git-dir so a safe.bareRepository=explicit config still allows it. */
const bare = (origin: string, ...args: string[]) => git(origin, '--git-dir', origin, ...args)
const field = (origin: string, rev: string, format: string) => bare(origin, 'log', '-1', `--format=${format}`, rev)
const parents = (origin: string, rev: string) => bare(origin, 'rev-list', '--parents', '-n', '1', rev).split(' ').slice(1)
/** Whether the bare repo holds the object at all, reachable or not. */
const hasObject = (origin: string, sha: string) => spawnSync('git', ['--git-dir', origin, 'cat-file', '-e', sha]).status === 0

describe('worktree ship', () => {
  it('merges --no-ff into main, then removes the worktree and branch', async () => {
    const root = repo()
    const path = worktree(root, 'feat')
    commit(path, 'b.txt')

    const r = await script(path, 'ship', 'feat', 'adds b')

    expect(r.code).toBe(0)
    expect(git(root, 'log', '-1', '--format=%s')).toBe('Merge claude/feat: adds b')
    expect(git(root, 'rev-list', '--count', 'HEAD^2..HEAD')).toBe('1') // a real merge commit, not a fast-forward
    expect(existsSync(join(root, 'b.txt'))).toBe(true)
    expect(existsSync(path)).toBe(false)
    expect(branches(root)).toEqual(['main'])
  })

  it('refuses to publish on top of an origin that holds local history, and still finishes the ship', async () => {
    const root = repo()
    const origin = bareOrigin(root)
    git(root, 'push', '-q', 'origin', 'main') // origin's main is the private history, as before the repo went public
    const before = bare(origin, 'rev-parse', 'main')
    const path = worktree(root, 'feat')
    commit(path, 'b.txt')

    const r = await script(path, 'ship', 'feat', 'adds b')

    expect(r.code).toBe(0)
    expect(r.out).toContain('is part of local main')
    expect(bare(origin, 'rev-parse', 'main')).toBe(before)
    expect(git(root, 'log', '-1', '--format=%s')).toBe('Merge claude/feat: adds b')
    expect(existsSync(path)).toBe(false)
  })

  it('shell-quotes the retry command it prints when publishing fails', async () => {
    const root = repo()
    git(root, 'remote', 'add', 'origin', join(tmpdir(), 'worktree-no-such-origin'))
    const path = worktree(root, 'feat')
    commit(path, 'b.txt')

    const r = await script(path, 'ship', 'feat', `fix "Send" $(touch x) it's`)

    expect(r.out).toContain(`publish 'fix "Send" $(touch x) it'\\''s'`)
  })

  /** A stand-in release script that records how it was run, so a ship's release can be seen without GitHub. */
  function releaseStub(root: string) {
    const log = join(root, '..', `release-${Date.now()}.log`)
    dirs.push(log)
    const stub = join(root, '..', `release-stub-${Date.now()}.mjs`)
    dirs.push(stub)
    writeFileSync(stub, `import { appendFileSync } from 'node:fs'\nappendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n')\n`)
    return { stub, runs: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []) }
  }

  it('releases a patch after publishing a ship that changes the app', async () => {
    const root = repo()
    bareOrigin(root)
    const release = releaseStub(root)
    const path = worktree(root, 'feat')
    commit(path, 'b.txt')

    const r = await scriptWith({ ORBIT_RELEASE_SCRIPT: release.stub }, path, 'ship', 'feat', 'adds b')

    expect(r.code).toBe(0)
    expect(release.runs()).toEqual(['patch'])
  })

  it('does not release a docs-only ship', async () => {
    const root = repo()
    bareOrigin(root)
    const release = releaseStub(root)
    const path = worktree(root, 'docs')
    commit(path, 'NOTES.md')

    const r = await scriptWith({ ORBIT_RELEASE_SCRIPT: release.stub }, path, 'ship', 'docs', 'notes')

    expect(r.code).toBe(0)
    expect(r.out).toContain('docs only: no release')
    expect(release.runs()).toEqual([])
  })

  it('does not release when publishing failed', async () => {
    const root = repo()
    git(root, 'remote', 'add', 'origin', join(tmpdir(), 'worktree-no-such-origin'))
    const release = releaseStub(root)
    const path = worktree(root, 'feat')
    commit(path, 'b.txt')

    await scriptWith({ ORBIT_RELEASE_SCRIPT: release.stub }, path, 'ship', 'feat', 'adds b')

    expect(release.runs()).toEqual([])
  })

  it('publishes the first ship to an empty origin as one root commit of main, never the local history', async () => {
    const root = repo()
    const origin = bareOrigin(root)
    const path = worktree(root, 'feat')
    commit(path, 'b.txt')
    const localOnly = git(path, 'rev-parse', 'HEAD')

    const r = await script(path, 'ship', 'feat', 'adds b')

    expect(r.code).toBe(0)
    expect(r.out).toContain('(its first commit): adds b')
    expect(bare(origin, 'rev-list', '--count', 'main')).toBe('1')
    expect(parents(origin, 'main')).toEqual([])
    expect(bare(origin, 'rev-parse', 'main^{tree}')).toBe(git(root, 'rev-parse', 'main^{tree}'))
    expect(field(origin, 'main', '%s')).toBe('adds b')
    expect(field(origin, 'main', '%an <%ae>')).toBe(PUBLIC_AUTHOR)
    expect(field(origin, 'main', '%cn <%ce>')).toBe(PUBLIC_AUTHOR)
    for (const sha of [localOnly, git(root, 'rev-parse', 'main'), git(root, 'rev-parse', 'main^1')]) expect(hasObject(origin, sha)).toBe(false)
    expect(git(root, 'rev-parse', 'refs/remotes/origin/main')).toBe(bare(origin, 'rev-parse', 'main'))
  })

  it("publishes each later ship as one commit on origin's main, by ORBIT_PUBLIC_AUTHOR when set", async () => {
    const root = repo()
    const origin = bareOrigin(root)
    const first = worktree(root, 'first')
    commit(first, 'b.txt')
    expect((await script(first, 'ship', 'first', 'adds b')).code).toBe(0)
    const published = bare(origin, 'rev-parse', 'main')
    const second = worktree(root, 'second')
    commit(second, 'c.txt')
    commit(second, 'd.txt')
    const localOnly = git(second, 'rev-parse', 'HEAD~1')

    const r = await scriptWith({ ORBIT_PUBLIC_AUTHOR: 'Someone Else <se@example.com>' }, second, 'ship', 'second', 'adds c and d')

    expect(r.code).toBe(0)
    expect(r.out).toContain('published main to origin as')
    expect(bare(origin, 'rev-list', '--count', 'main')).toBe('2')
    expect(parents(origin, 'main')).toEqual([published])
    expect(bare(origin, 'rev-parse', 'main^{tree}')).toBe(git(root, 'rev-parse', 'main^{tree}'))
    expect(field(origin, 'main', '%s')).toBe('adds c and d')
    expect(field(origin, 'main', '%an <%ae> %cn <%ce>')).toBe('Someone Else <se@example.com> Someone Else <se@example.com>')
    expect(hasObject(origin, localOnly)).toBe(false)
  })

  it("pushes nothing when the ship leaves main's tree as origin already has it", async () => {
    const root = repo()
    const origin = bareOrigin(root)
    const first = worktree(root, 'first')
    commit(first, 'b.txt')
    expect((await script(first, 'ship', 'first', 'adds b')).code).toBe(0)
    const published = bare(origin, 'rev-parse', 'main')
    const undo = worktree(root, 'undo')
    commit(undo, 'tmp.txt')
    git(undo, 'rm', '-q', 'tmp.txt')
    git(undo, 'commit', '-q', '-m', 'remove tmp.txt')

    const r = await script(undo, 'ship', 'undo', 'adds and removes tmp')

    expect(r.code).toBe(0)
    expect(r.out).toContain("origin's main already has main's tree: nothing to publish")
    expect(bare(origin, 'rev-parse', 'main')).toBe(published)
    expect(existsSync(undo)).toBe(false)
  })

  it('refuses before merging when ORBIT_PUBLIC_AUTHOR is malformed', async () => {
    const root = repo()
    bareOrigin(root)
    const path = worktree(root, 'feat')
    commit(path, 'b.txt')

    const r = await scriptWith({ ORBIT_PUBLIC_AUTHOR: 'no email here' }, path, 'ship', 'feat', 'adds b')

    expect(r.code).toBe(1)
    expect(r.out).toContain('ORBIT_PUBLIC_AUTHOR must look like "Name <email>"')
    expect(git(root, 'log', '-1', '--format=%s')).toBe('init')
  })

  it('still finishes the ship when the push to origin fails, and says so', async () => {
    const root = repo()
    git(root, 'remote', 'add', 'origin', join(tmpdir(), 'worktree-no-such-origin'))
    const path = worktree(root, 'feat')
    commit(path, 'b.txt')

    const r = await script(path, 'ship', 'feat', 'adds b')

    expect(r.code).toBe(0)
    expect(r.out).toContain("publishing to origin failed: the next ship publishes this change too, or run `node scripts/worktree.mjs publish 'adds b'`")
    expect(git(root, 'log', '-1', '--format=%s')).toBe('Merge claude/feat: adds b')
    expect(existsSync(path)).toBe(false)
    expect(branches(root)).toEqual(['main'])
  })

  it('stops a push that never answers (a prompt nobody sees, a dead network) and still finishes the ship', async () => {
    const root = repo()
    // An origin that accepts the connection and then says nothing, as a hung remote does.
    const hang = join(root, 'hang.sh')
    writeFileSync(hang, '#!/bin/sh\nexec sleep 30 2>/dev/null\n', { mode: 0o755 })
    git(root, 'config', 'protocol.ext.allow', 'always')
    git(root, 'remote', 'add', 'origin', `ext::${hang}`)
    const path = worktree(root, 'feat')
    commit(path, 'b.txt')

    const started = Date.now()
    const r = await scriptWith({ WORKTREE_PUSH_TIMEOUT_MS: '2000' }, path, 'ship', 'feat', 'adds b')

    expect(r.code).toBe(0)
    expect(Date.now() - started).toBeLessThan(25_000)
    expect(r.out).toContain('git ls-remote gave no answer within 2s, so it was stopped')
    expect(r.out).toContain('publishing to origin failed')
    expect(git(root, 'log', '-1', '--format=%s')).toBe('Merge claude/feat: adds b')
    expect(existsSync(path)).toBe(false)
    expect(branches(root)).toEqual(['main'])
  })

  it('refuses when main has moved, and leaves everything in place', async () => {
    const root = repo()
    const path = worktree(root, 'feat')
    commit(path, 'b.txt')
    commit(root, 'c.txt')

    const r = await script(path, 'ship', 'feat', 'adds b')

    expect(r.code).toBe(1)
    expect(r.out).toContain('main has moved')
    expect(git(root, 'log', '-1', '--format=%s')).toBe('add c.txt')
    expect(existsSync(path)).toBe(true)
  })

  it('refuses with uncommitted changes, before merging anything', async () => {
    const root = repo()
    const path = worktree(root, 'feat')
    commit(path, 'b.txt')
    writeFileSync(join(path, 'wip.txt'), 'wip\n')

    const r = await script(path, 'ship', 'feat', 'adds b')

    expect(r.code).toBe(1)
    expect(r.out).toContain('?? wip.txt')
    expect(git(root, 'log', '-1', '--format=%s')).toBe('init')
  })

  it('refuses while a process still runs inside the worktree, like a forgotten dev server', async () => {
    const root = repo()
    const path = worktree(root, 'feat')
    commit(path, 'b.txt')
    const server = spawn('sleep', ['30'], { cwd: path })
    try {
      const r = await script(root, 'ship', 'feat', 'adds b')

      expect(r.code).toBe(1)
      expect(r.out).toContain(`in use by pid ${server.pid}`)
      expect(git(root, 'log', '-1', '--format=%s')).toBe('init')
    } finally {
      server.kill()
    }
  })

  it("refuses cleanly when the main checkout's uncommitted edits are in the way, and leaves them intact", async () => {
    const root = repo()
    const path = worktree(root, 'feat')
    writeFileSync(join(path, 'a.txt'), 'branch edit\n')
    git(path, 'commit', '-q', '-am', 'edit a')
    writeFileSync(join(root, 'a.txt'), "another session's edit\n")

    const r = await script(root, 'ship', 'feat', 'edits a')

    expect(r.code).toBe(1)
    expect(r.out).toContain('git refused to merge')
    expect(r.out).not.toContain('    at ') // a message, not a stack trace
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe("another session's edit\n")
    expect(existsSync(path)).toBe(true)
  })

  it('refuses a branch with nothing to ship', async () => {
    const root = repo()
    worktree(root, 'empty')

    const r = await script(root, 'ship', 'empty', 'nothing')

    expect(r.code).toBe(1)
    expect(r.out).toContain('no commits beyond main')
  })
})

describe('worktree clean', () => {
  it('removes merged worktrees and branches, and keeps fresh, unmerged and dirty ones', async () => {
    const root = repo()
    const merged = worktree(root, 'merged')
    commit(merged, 'm.txt')
    git(root, 'merge', '-q', '--no-ff', 'claude/merged', '-m', 'Merge claude/merged')
    const fresh = worktree(root, 'fresh') // created a moment ago, no commits: someone's new work
    const unmerged = worktree(root, 'unmerged')
    commit(unmerged, 'u.txt')
    const dirty = worktree(root, 'dirty')
    commit(dirty, 'd.txt')
    git(root, 'merge', '-q', '--no-ff', 'claude/dirty', '-m', 'Merge claude/dirty')
    writeFileSync(join(dirty, 'wip.txt'), 'wip\n')
    git(root, 'branch', 'claude/stray', 'claude/merged') // a merged ref left behind with no worktree

    const r = await script(root, 'clean')

    expect(r.code).toBe(0)
    expect(existsSync(merged)).toBe(false)
    expect(existsSync(fresh)).toBe(true)
    expect(existsSync(unmerged)).toBe(true)
    expect(existsSync(dirty)).toBe(true)
    expect(r.out).toContain('kept claude/dirty')
    expect(branches(root).sort()).toEqual(['claude/dirty', 'claude/fresh', 'claude/unmerged', 'main'])
  })

  it('sweeps a merged worktree whose directory was deleted by hand, and keeps going past a failure', async () => {
    const root = repo()
    const gone = worktree(root, 'gone')
    commit(gone, 'g.txt')
    git(root, 'merge', '-q', '--no-ff', 'claude/gone', '-m', 'Merge claude/gone')
    rmSync(gone, { recursive: true, force: true })
    git(root, 'checkout', '-q', '-b', 'claude/a-held') // sorts before gone; checked out in the main checkout, so -d fails
    commit(root, 'h.txt')
    git(root, 'checkout', '-q', 'main')
    git(root, 'merge', '-q', '--no-ff', 'claude/a-held', '-m', 'Merge claude/a-held')
    git(root, 'checkout', '-q', 'claude/a-held')

    const r = await script(root, 'clean')

    expect(r.code).toBe(0)
    expect(r.out).toContain('removed claude/gone')
    expect(r.out).toContain('kept claude/a-held')
    expect(branches(root).sort()).toEqual(['claude/a-held', 'main'])
  })
})

describe('worktree publish', () => {
  it("fetches origin's main when this clone lacks it, and builds on it", async () => {
    const root = repo()
    const origin = bareOrigin(root)
    // Published from elsewhere (another machine's clone), so root has never seen that commit.
    const elsewhere = repo()
    commit(elsewhere, 'e.txt')
    git(elsewhere, 'remote', 'add', 'origin', origin)
    git(elsewhere, 'push', '-q', 'origin', 'main')
    const theirs = bare(origin, 'rev-parse', 'main')
    expect(hasObject(join(root, '.git'), theirs)).toBe(false)

    const r = await script(root, 'publish', 'from root')

    expect(r.code).toBe(0)
    expect(r.out).toContain('published main to origin as')
    expect(parents(origin, 'main')).toEqual([theirs])
    expect(bare(origin, 'rev-parse', 'main^{tree}')).toBe(git(root, 'rev-parse', 'main^{tree}'))
    expect(field(origin, 'main', '%s|%an <%ae>|%cn <%ce>')).toBe(`from root|${PUBLIC_AUTHOR}|${PUBLIC_AUTHOR}`)
    expect(git(root, 'rev-parse', 'refs/remotes/origin/main')).toBe(bare(origin, 'rev-parse', 'main'))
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
