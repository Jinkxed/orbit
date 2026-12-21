// @vitest-environment node
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { git, tempRepo } from '../main/git/repo'
import { alive, killAll } from '../processes'

vi.setConfig({ testTimeout: 90_000 }) // each case starts several Node processes, at a second or more each on a loaded machine
const SCRIPT = resolve(__dirname, '../../scripts/worktree.mjs')

const roots: string[] = []
/** Processes a case left running on purpose, killed when it ends. */
const strays: number[] = []
afterEach(async () => {
  await killAll(strays.splice(0))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A repo on main with one commit and an identity of its own, the shape of the Orbit main checkout, and the folder it is in. */
async function checkout(): Promise<{ root: string; repo: string }> {
  const made = await tempRepo('worktree-strays-')
  roots.push(made.root)
  appendFileSync(join(made.repo, '.git', 'config'), '[user]\n\temail = test@example.com\n\tname = Test\n[commit]\n\tgpgSign = false\n')
  return made
}

/** Runs the worktree script in `cwd` without blocking the worker; its two output streams together. */
const script = (cwd: string, ...args: string[]) =>
  new Promise<{ code: number | null; out: string }>((done, fail) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.setEncoding('utf8').on('data', (d: string) => (out += d))
    child.stderr.setEncoding('utf8').on('data', (d: string) => (out += d))
    child.on('error', fail)
    child.on('close', (code) => done({ code, out }))
  })

/**
 * Starts `command` in `cwd` through a shell that exits at once, so launchd adopts it: the state of a process whose
 * test run or session was killed. Returns its pid.
 */
function orphan(cwd: string, command: string, ...args: string[]): number {
  const pid = Number(execFileSync('sh', ['-c', '"$@" >/dev/null 2>&1 & echo $!', 'sh', command, ...args], { cwd, encoding: 'utf8' }).trim())
  strays.push(pid)
  return pid
}

/** A symlink at `path` to the runtime running the tests, so a process started through it carries that path as its command. */
function runtimeAt(path: string): string {
  mkdirSync(dirname(path), { recursive: true })
  symlinkSync(process.execPath, path)
  return path
}

const STAYS = 'setInterval(() => {}, 1000)'
/** A script that says it is up by writing the file named as its argument, then only stays alive. */
const LEFT = `import { writeFileSync } from 'node:fs'\nwriteFileSync(process.argv[2], '')\n${STAYS}\n`
/** The same for `node -e`, whose first argument is the file to write. */
const LEFT_INLINE = `require('node:fs').writeFileSync(process.argv[1], ''); ${STAYS}`
/** A script that starts a child of its own, writes the child's pid to the file named as its argument, and stays alive. */
const PARENT = `import { spawn } from 'node:child_process'\nimport { writeFileSync } from 'node:fs'\nconst child = spawn(process.execPath, ['-e', ${JSON.stringify(STAYS)}], { stdio: 'ignore' })\nwriteFileSync(process.argv[2], String(child.pid))\n${STAYS}\n`

const written = (...files: string[]) => vi.waitFor(() => expect(files.filter((f) => !existsSync(f))).toEqual([]), { timeout: 30_000, interval: 100 })

describe('worktree clean', () => {
  it('spares a reused pid and a tree running a worker from a surviving sibling', async () => {
    const { root, repo } = await checkout()
    const gone = join(repo, '.claude', 'worktrees', 'foo')
    const kept = gone + '-bar'
    mkdirSync(kept, { recursive: true })
    // Only our disposable sleepers are ever listed. The second reading gives the first pid to a worker.
    const sleeper = () => orphan('/', '/bin/sleep', '600')
    const reused = sleeper()
    const parent = sleeper()
    const worker = sleeper()
    writeFileSync(join(root, 'ps'), `#!/bin/sh
if [ -f seen ]; then touch rechecked; echo "${reused} 1 ${kept}/worker"
else echo "${reused} 1 ${gone}/old"; touch seen; fi
echo "${parent} 1 ${gone}/runner"
echo "${worker} ${parent} ${kept}/worker"
`, { mode: 0o755 })
    vi.stubEnv('PATH', root + ':' + process.env.PATH)
    try {
      const result = await script(repo, 'clean')
      expect(result.code).toBe(0)
      expect(result.out).not.toContain('could not')
      expect(existsSync(join(repo, 'rechecked'))).toBe(true)
      expect([reused, parent, worker].map(alive)).toEqual([true, true, true])
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('stops the parentless processes a removed worktree left, each with what it started, and leaves every other one', async () => {
    const { root, repo } = await checkout()
    const gone = join(repo, '.claude', 'worktrees', 'gone')
    const kept = join(repo, '.claude', 'worktrees', 'gone-bar')
    // An app that lives outside the repository and was opened on the folder (an editor), and one the worktree built.
    const editor = runtimeAt(join(root, 'Editor.app', 'Contents', 'MacOS', 'editor'))
    const devBuild = runtimeAt(join(gone, 'node_modules', 'Dev.app', 'Contents', 'MacOS', 'dev'))
    mkdirSync(kept)
    for (const dir of [gone, kept]) writeFileSync(join(dir, 'left.mjs'), LEFT)
    writeFileSync(join(gone, 'parent.mjs'), PARENT)
    const up = (name: string) => join(root, `${name}.up`)
    // What a test run's leftover is started by: plain `node`. The suite's own runtime is the Electron binary, whose
    // path is an app bundle outside this repository, and the sweep spares those.
    const node = runtimeAt(join(root, 'node'))

    // The removed worktree's own: a script of its, one that started a child, and its dev build of the app.
    const itsScript = orphan('/', node, join(gone, 'left.mjs'), up('script'))
    const parent = orphan('/', node, join(gone, 'parent.mjs'), up('parent'))
    const itsApp = orphan('/', devBuild, '-e', LEFT_INLINE, up('app'))
    // Not its own: only started in its folder (as tmux or pm2 would be), of a worktree that is there, naming both,
    // naming one that is there with a colon after the path, and an editor opened on it.
    const folderOnly = orphan(gone, node, '-e', LEFT_INLINE, up('folder'))
    const stillWanted = orphan('/', node, join(kept, 'left.mjs'), up('wanted'))
    const namesBoth = orphan('/', node, join(kept, 'left.mjs'), up('both'), join(gone, 'baseline.json'))
    const punctuated = orphan('/', node, '-e', LEFT_INLINE, up('punctuated'), `--path=${kept}:/usr/bin`)
    const anEditor = orphan('/', editor, join(gone, 'left.mjs'), up('editor'))
    // Each has loaded its script before the folder goes, or Node would fail to find it and exit by itself.
    await written(...['script', 'parent', 'app', 'folder', 'wanted', 'both', 'punctuated', 'editor'].map(up))
    const child = Number(readFileSync(up('parent'), 'utf8'))
    strays.push(child)
    rmSync(gone, { recursive: true, force: true })

    const r = await script(repo, 'clean')

    expect(r.code).toBe(0)
    expect(r.out).toContain('stopped 4 processes left by removed worktrees (gone)')
    expect(r.out).not.toContain('could not stop')
    expect({ itsScript: alive(itsScript), parent: alive(parent), child: alive(child), itsApp: alive(itsApp) }).toEqual({
      itsScript: false,
      parent: false,
      child: false,
      itsApp: false,
    })
    const others = { folderOnly, stillWanted, namesBoth, punctuated, anEditor }
    expect(Object.fromEntries(Object.entries(others).map(([name, pid]) => [name, alive(pid)]))).toEqual({
      folderOnly: true,
      stillWanted: true,
      namesBoth: true,
      punctuated: true,
      anEditor: true,
    })

    // With nothing left to stop, it says nothing of strays.
    const again = await script(repo, 'clean')
    expect(again.code).toBe(0)
    expect(again.out).not.toContain('left by')
  })
})

describe('worktree ship', () => {
  it('stops what the shipped worktree left running detached, once the worktree is removed', async () => {
    const { root, repo } = await checkout()
    const path = join(repo, '.claude', 'worktrees', 'feat')
    await git(repo, 'worktree', 'add', '-q', path, '-b', 'claude/feat', 'main')
    writeFileSync(join(path, 'left.mjs'), LEFT)
    await git(path, 'add', 'left.mjs')
    await git(path, 'commit', '-q', '-m', 'feat')
    // Its folder is /, as a detached test server's is, so the in-use check does not hold the ship back.
    const left = orphan('/', runtimeAt(join(root, 'node')), join(path, 'left.mjs'), join(root, 'left.up'))
    await written(join(root, 'left.up'))

    const r = await script(repo, 'ship', 'feat', 'a feature')

    expect(r.code).toBe(0)
    expect(existsSync(path)).toBe(false)
    expect(r.out).toContain('stopped 1 process left by removed worktrees (feat)')
    expect(alive(left)).toBe(false)
  })
})
