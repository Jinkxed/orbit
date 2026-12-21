// @vitest-environment node
import { execFile } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { listFolderFiles } from '../../../src/main/files'
import { landedAfterRemoval, probeGit } from '../../../src/main/git/probe'
import { cleanUpWorktree } from '../../../src/main/outside/worktreeCleanup'
import { commitIn, copyFixture, git } from './repo'

const execFileAsync = promisify(execFile)

/** git as a person would run it in `cwd`: no config of the test's own, so the repository's runs whatever it names. */
const plainGit = (cwd: string, ...args: string[]) => execFileAsync('git', args, { cwd, encoding: 'utf8' }).catch(() => undefined)

/** Hooks a repository could hold that Orbit's own git starts would reach (worktree add, commit, branch -D, push). */
const HOOKS = ['post-checkout', 'pre-commit', 'post-commit', 'reference-transaction', 'pre-push', 'pre-auto-gc']

describe("Orbit's own git calls run no command the repository's config names", () => {
  /** The starting repositories, made once for the file and copied per case (git launches are slow to start here). */
  let fixtures: string
  /** feat's one commit. */
  let featSha: string
  let root: string
  let repo: string
  let wt: string
  let remote: string
  /** The file each trap appends its name to: what of the repository's config ran. */
  let ran: string

  /** A script at `path` that appends `label` to `ran` and fails. */
  const trap = (path: string, label: string) => {
    writeFileSync(path, `#!/bin/sh\necho ${label} >> '${ran}'\nexit 1\n`)
    chmodSync(path, 0o755)
  }
  const whatRan = () => (existsSync(ran) ? readFileSync(ran, 'utf8').split('\n').filter(Boolean) : [])
  /** Appends a section of `[section "name"]` settings to repo's config, as git would write them. */
  const configure = (section: string, settings: Record<string, string>) =>
    appendFileSync(join(repo, '.git', 'config'), `[${section}]\n${Object.entries(settings).map(([k, v]) => `\t${k} = "${v}"\n`).join('')}`)
  /** Points `ref` of repo at `target`: a sha, or `ref: <other ref>` for a symbolic one. */
  const setRef = (ref: string, target: string) => {
    mkdirSync(dirname(join(repo, '.git', ref)), { recursive: true })
    writeFileSync(join(repo, '.git', ref), `${target}\n`)
  }

  /** Cleans up wt as Done does. */
  const clean = () => cleanUpWorktree({ name: basename(wt), path: wt }, false, async () => 0)
  /** Cleans up wt with feat on origin's main as this clone knows it, so its remote copy is due to be deleted. */
  const cleanMerged = () => {
    setRef('refs/remotes/origin/main', featSha)
    return clean()
  }
  /** Whether remote.git still holds feat (a loose ref: the fixture pushed it and nothing packed it). */
  const remoteHasFeat = () => existsSync(join(remote, 'refs', 'heads', 'feat'))

  /**
   * Sets the repository's config to name a command wherever git would run one Orbit's calls reach: an fsmonitor, every
   * hook, and a signing program for commits and for reading signatures.
   */
  const armTraps = () => {
    const hooks = join(root, 'hooks')
    mkdirSync(hooks)
    for (const hook of HOOKS) trap(join(hooks, hook), hook)
    trap(join(root, 'fsmonitor'), 'fsmonitor')
    trap(join(root, 'gpg'), 'gpg')
    configure('core', { fsmonitor: join(root, 'fsmonitor'), hooksPath: hooks })
    configure('commit', { gpgSign: 'true' })
    configure('log', { showSignature: 'true' })
    configure('gpg', { program: join(root, 'gpg') })
  }

  // repo (main, one commit) with the worktree wt on feat, one commit ahead and pushed to origin (a bare remote.git),
  // origin/HEAD set as a clone has it.
  beforeAll(async () => {
    fixtures = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-own-calls-fixtures-')))
    const fixRepo = join(fixtures, 'repo')
    mkdirSync(fixRepo)
    await git(fixRepo, 'init', '-q', '-b', 'main')
    await commitIn(fixRepo, 'README')
    await git(fixtures, 'init', '-q', '--bare', '-b', 'main', join(fixtures, 'remote.git'))
    await git(fixRepo, 'remote', 'add', 'origin', join(fixtures, 'remote.git'))
    await git(fixRepo, 'push', '-q', '-u', 'origin', 'main')
    await git(fixRepo, 'remote', 'set-head', 'origin', 'main')
    await git(fixRepo, 'worktree', 'add', '-q', '-b', 'feat', join(fixtures, 'wt'))
    featSha = await commitIn(join(fixtures, 'wt'), 'feat-0')
    await git(join(fixtures, 'wt'), 'push', '-q', '-u', 'origin', 'feat')
  })
  afterAll(() => rmSync(fixtures, { recursive: true, force: true }))

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-own-calls-')))
    repo = join(root, 'repo')
    wt = join(root, 'wt')
    remote = join(root, 'remote.git')
    ran = join(root, 'ran')
    copyFixture(fixtures, root)
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })

  it('the traps run for git as a person runs it, so a quiet trap below means Orbit switched it off', async () => {
    armTraps()
    await plainGit(wt, 'status')
    await plainGit(repo, 'branch', 'scratch')
    // --no-verify: past the pre-commit trap, which would stop the commit before it is signed.
    await plainGit(wt, 'commit', '-q', '--no-verify', '--allow-empty', '-m', 'signed')
    expect(whatRan()).toEqual(expect.arrayContaining(['fsmonitor', 'reference-transaction', 'gpg']))
  })

  it('reading progress, listing files and cleaning up a worktree run none of them', async () => {
    armTraps()

    // Progress: feat is ahead of main and not on it, so the reading checks for a squash too.
    const reading = await probeGit(wt)
    expect(reading).toMatchObject({ branch: 'feat', state: 'committed', ahead: 1, base: 'main' })
    expect(await landedAfterRemoval(reading!.commonDir, featSha, 'main')).toBe(false)
    expect(whatRan()).toEqual([])

    expect(await listFolderFiles(wt)).toEqual({ files: ['README', 'feat-0'], truncated: false })
    expect(whatRan()).toEqual([])

    // feat on origin's main as this clone knows it, so the cleanup removes the worktree, deletes the branch and pushes
    // its remote delete.
    expect(await cleanMerged()).toEqual({ status: 'removed', name: 'wt', branch: 'feat' })
    expect(existsSync(wt)).toBe(false)
    expect(remoteHasFeat()).toBe(false)
    expect(whatRan()).toEqual([])
  })

  it("leaves the remote branch, saying why, when the repository's own config names a command for reaching the remote", async () => {
    trap(join(root, 'receive-pack'), 'receive-pack')
    configure('remote "origin"', { receivepack: join(root, 'receive-pack') })
    // The control: a push as a person runs it here does run that command.
    await plainGit(repo, 'push', 'origin', '--delete', 'refs/heads/no-such-branch')
    expect(whatRan()).toEqual(['receive-pack'])
    rmSync(ran)

    const cleanup = await cleanMerged()
    expect(cleanup).toEqual({
      status: 'removed',
      name: 'wt',
      branch: 'feat',
      remoteLeft: "The merged branch feat is still on origin. Orbit left it there because this project's own git settings run a program to connect to origin (remote.origin.receivepack), and Orbit does not run those by itself. You can delete the branch on origin yourself.",
    })
    expect(existsSync(wt)).toBe(false)
    expect(remoteHasFeat()).toBe(true)
    expect(whatRan()).toEqual([])
  })

  it.each([
    [
      'a file its config includes',
      () => {
        writeFileSync(join(root, 'extra.config'), `[core]\n\tsshCommand = "${join(root, 'ssh')}"\n`)
        configure('include', { path: join(root, 'extra.config') })
      },
    ],
    [
      'its worktree config',
      () => {
        configure('core', { repositoryformatversion: '1' })
        configure('extensions', { worktreeConfig: 'true' })
        writeFileSync(join(repo, '.git', 'config.worktree'), `[core]\n\tsshCommand = "${join(root, 'ssh')}"\n`)
      },
    ],
  ])('counts a connection command the repository names in %s', async (_, setUp) => {
    setUp()
    const cleanup = await cleanMerged()
    expect(cleanup).toMatchObject({ status: 'removed', branch: 'feat', remoteLeft: expect.stringContaining('(core.sshcommand)') })
    expect(remoteHasFeat()).toBe(true)
  })

  it('runs no hook or command of a remote that is a repository on this Mac', async () => {
    trap(join(remote, 'hooks', 'pre-receive'), 'remote-pre-receive')
    // And a command that receive-pack runs to list the refs of the repository's alternates (one borrows repo's objects).
    trap(join(root, 'alternate-refs'), 'alternate-refs')
    appendFileSync(join(remote, 'config'), `[core]\n\talternateRefsCommand = "${join(root, 'alternate-refs')}"\n`)
    mkdirSync(join(remote, 'objects', 'info'), { recursive: true })
    writeFileSync(join(remote, 'objects', 'info', 'alternates'), `${join(repo, '.git', 'objects')}\n`)
    // The control: a push as a person runs it here starts that repository's own receive-pack, which runs them.
    await plainGit(repo, 'push', 'origin', 'main:refs/heads/control')
    expect([...new Set(whatRan())].sort()).toEqual(['alternate-refs', 'remote-pre-receive'])
    rmSync(ran)
    expect(await cleanMerged()).toEqual({ status: 'removed', name: 'wt', branch: 'feat' })
    expect(remoteHasFeat()).toBe(false)
    expect(whatRan()).toEqual([])
  })

  it("leaves the remote branch when the repository's own config picks the remote's helper program", async () => {
    configure('remote "origin"', { vcs: 'example' })
    expect(await cleanMerged()).toMatchObject({ status: 'removed', remoteLeft: expect.stringContaining('(remote.origin.vcs)') })
    expect(remoteHasFeat()).toBe(true)
  })

  it('leaves the remote branch, saying why, when its pushes go both to this Mac and to a server', async () => {
    configure('remote "origin"', { pushurl: remote })
    await git(repo, 'config', '--add', 'remote.origin.pushurl', 'https://example.invalid/team/app.git')
    expect(await cleanMerged()).toMatchObject({ status: 'removed', remoteLeft: expect.stringContaining('to both a folder on this Mac and a server') })
    expect(remoteHasFeat()).toBe(true)
  })

  it("deletes the remote branch as before when only the user's own config names those commands", async () => {
    // Named, never run: a push to a folder asks for no password.
    const global = join(root, 'global.config')
    writeFileSync(global, `[credential]\n\thelper = "${join(root, 'helper')}"\n[core]\n\taskPass = "${join(root, 'helper')}"\n`)
    vi.stubEnv('GIT_CONFIG_GLOBAL', global)
    expect(await cleanMerged()).toEqual({ status: 'removed', name: 'wt', branch: 'feat' })
    expect(remoteHasFeat()).toBe(false)
  })

  it("passes a remote named like an option to push as a name, never as push's option", async () => {
    // A remote whose name, as an option, would have push run the trap as its receive-pack. feat's upstream is on it,
    // and its copy of main holds feat, so the cleanup deletes feat there.
    const name = `--receive-pack=${join(root, 'receive-pack')}`
    trap(join(root, 'receive-pack'), 'receive-pack')
    configure(`remote "${name}"`, { url: remote, fetch: `+refs/heads/*:refs/remotes/${name}/*` })
    configure('branch "feat"', { remote: name })
    setRef(`refs/remotes/${name}/feat`, featSha)
    setRef(`refs/remotes/${name}/main`, featSha)
    setRef(`refs/remotes/${name}/HEAD`, `ref: refs/remotes/${name}/main`)
    expect(await git(repo, 'for-each-ref', '--format=%(upstream:remotename)', 'refs/heads/feat')).toBe(name)

    expect(await clean()).toEqual({ status: 'removed', name: 'wt', branch: 'feat' })
    expect(remoteHasFeat()).toBe(false)
    expect(whatRan()).toEqual([])
  })
})
