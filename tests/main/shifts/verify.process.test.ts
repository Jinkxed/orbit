// @vitest-environment node
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SpawnAppServer } from '../../../src/main/providers/codex/appServer'
import { verifyResult } from '../../../src/main/shifts/verify'
import { allocateWorkspace, commitSnapshot, resultTree, type Workspace } from '../../../src/main/shifts/workspace'
import { useTempOrbitHome, waitUntil } from '../../processes'
import { FakeAppServer, HOLD, Reject } from '../providers/fakeAppServer'
import { git, tempRepo } from '../git/repo'

// Orbit's check of a worker's result on real git, the check's app-server a stand-in in this process that runs the
// command with no fence (the fence is the live route test's to prove): what the result tree binds, from a worker folder
// that is a package inside the repository, as the dispatcher makes it.

useTempOrbitHome()

let root: string
let repo: string
let base: string
/** The commands the stand-in ran: a refused result runs none. */
let ran: string[][]
/**
 * How the stand-in answers `command/exec`: runs the command, refuses it with a JSON-RPC error, or holds it unanswered
 * until `command/exec/terminate` ends it (a check still running).
 */
let exec: 'run' | 'refuse' | 'hold'

/**
 * The check runner's app-server, standing in: answers `initialize`, and runs `command/exec`'s command in its folder,
 * answering with its exit code and output (or as `exec` says).
 */
const appServer: SpawnAppServer = () => {
  const server = new FakeAppServer([])
  server.handlers.set('initialize', () => ({}))
  /** The held command's request id, once `exec` is 'hold'. */
  let held: unknown
  server.handlers.set('command/exec/terminate', () => {
    if (held !== undefined) server.emitLine({ id: held, result: { exitCode: 143, stdout: '', stderr: '' } })
    return {}
  })
  server.handlers.set('command/exec', (params, id) => {
    const command = params['command'] as string[]
    ran.push(command)
    if (exec === 'refuse') return new Reject('the sandbox refused it')
    held = id
    if (exec === 'hold') return HOLD
    const [file, ...args] = command
    execFile(file!, args, { cwd: params['cwd'] as string, encoding: 'utf8' }, (err, out, errOut) =>
      server.emitLine({ id, result: { exitCode: err ? Number((err as { code?: unknown }).code ?? 1) : 0, stdout: out, stderr: errOut } }),
    )
    return HOLD
  })
  return server
}

beforeEach(async () => {
  ;({ root, repo } = await tempRepo('orbit-shift-verify-'))
  ran = []
  exec = 'run'
  // A package inside the repository: the worker's folder. Its check passes once value.txt says what tests/expected.txt
  // does; the repository root has a tests folder of its own, outside the package.
  mkdirSync(join(repo, 'pkg', 'tests'), { recursive: true })
  mkdirSync(join(repo, 'tests'))
  writeFileSync(join(repo, 'pkg', 'value.txt'), 'old\n')
  writeFileSync(join(repo, 'pkg', 'tests', 'expected.txt'), 'new\n')
  writeFileSync(join(repo, 'pkg', 'check.sh'), 'cmp value.txt tests/expected.txt\n')
  writeFileSync(join(repo, 'tests', 'root.txt'), 'root\n')
  await git(repo, 'add', '.')
  await git(repo, 'commit', '-q', '-m', 'package')
  base = await git(repo, 'rev-parse', 'HEAD')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

/** A workspace for the package, as the dispatcher makes one: its folder is the package's place in the worktree. */
const workspace = (): Promise<Workspace> => allocateWorkspace(join(repo, 'pkg'), { root: repo }, randomUUID(), base)

const logPath = () => join(root, 'evidence', 'check.log')

const verify = (ws: Workspace, pinned: string[] = [], { check = 'sh check.sh', signal = new AbortController().signal } = {}) =>
  verifyResult({
    bin: '/fake/codex',
    root: ws.root,
    folder: ws.folder,
    branch: ws.branch,
    baseCommit: base,
    fence: { scratch: join(root, 'scratch'), denied: [] },
    check,
    pinned,
    logPath: logPath(),
    message: 'Shift: verified',
    signal,
    spawn: appServer,
  })

const branchHead = (ws: Workspace) => git(ws.root, 'rev-parse', `refs/heads/${ws.branch}`)

describe('verifyResult from a package folder', () => {
  it('reads a pin from the worker folder: a changed pinned file there refuses the result, and the check never runs', async () => {
    const ws = await workspace()
    expect(ws.folder).toBe(join(ws.root, 'pkg'))
    // The gamed check: the expected output edited to match, so `sh check.sh` would pass.
    writeFileSync(join(ws.folder, 'tests', 'expected.txt'), 'old\n')
    const verified = await verify(ws, ['tests'])
    expect(verified).toEqual({
      result: 'pinned_changed',
      exitCode: null,
      inputTree: expect.stringMatching(/^[0-9a-f]{40}$/),
      snapshotCommit: null,
      logPath: null,
      detail: 'Changed pinned paths: pkg/tests/expected.txt',
    })
    expect(ran).toEqual([])
    expect(await branchHead(ws)).toBe(base)
  })

  it('a change outside the folder is not a pin of the same name: the check runs, passes and commits that tree', async () => {
    const ws = await workspace()
    writeFileSync(join(ws.folder, 'value.txt'), 'new\n')
    writeFileSync(join(ws.root, 'tests', 'root.txt'), 'changed\n')
    const verified = await verify(ws, ['tests'])
    expect(verified).toMatchObject({ result: 'passed', exitCode: 0, detail: null })
    expect(ran).toEqual([['/bin/sh', '-c', 'sh check.sh']])
    expect(await branchHead(ws)).toBe(verified.snapshotCommit)
    expect(await git(ws.root, 'rev-parse', `${verified.snapshotCommit}^{tree}`)).toBe(verified.inputTree)
    expect(await git(ws.root, 'show', `${verified.snapshotCommit}:tests/root.txt`)).toBe('changed')
  })
})

describe('verifyResult with a nested repository', () => {
  it('refuses a result holding a repository made in the workspace, naming it, and commits nothing', async () => {
    const ws = await workspace()
    writeFileSync(join(ws.folder, 'value.txt'), 'new\n')
    const nested = join(ws.folder, 'vendor', 'lib')
    mkdirSync(nested, { recursive: true })
    await git(nested, 'init', '-q')
    writeFileSync(join(nested, 'f.txt'), 'one\n')
    await git(nested, 'add', '.')
    await git(nested, 'commit', '-q', '-m', 'nested')
    const verified = await verify(ws)
    expect(verified).toMatchObject({
      result: 'unavailable',
      exitCode: null,
      snapshotCommit: null,
      detail: 'The result holds a nested repository at pkg/vendor/lib, whose files Orbit cannot check',
    })
    // The tree holds only a commit id where its files are: they could change under a check without changing it.
    expect(await git(ws.root, 'ls-tree', verified.inputTree!, 'pkg/vendor/lib')).toMatch(/^160000 commit [0-9a-f]{40}\tpkg\/vendor\/lib$/)
    expect(ran).toEqual([])
    expect(await branchHead(ws)).toBe(base)
  })

  it('cannot read a result holding a repository with no commit yet: the check rejects naming it, and commits nothing', async () => {
    const ws = await workspace()
    const nested = join(ws.folder, 'vendor', 'lib')
    mkdirSync(nested, { recursive: true })
    await git(nested, 'init', '-q')
    writeFileSync(join(nested, 'f.txt'), 'one\n')
    await expect(verify(ws)).rejects.toThrow('vendor/lib')
    expect(ran).toEqual([])
    expect(await branchHead(ws)).toBe(base)
  })

  it('still refuses a new repository the result registers as a submodule git is told to ignore', async () => {
    const ws = await workspace()
    writeFileSync(join(ws.root, '.gitmodules'), '[submodule "lib"]\n\tpath = pkg/vendor/lib\n\turl = ./lib\n\tignore = all\n')
    const nested = join(ws.folder, 'vendor', 'lib')
    mkdirSync(nested, { recursive: true })
    await git(nested, 'init', '-q')
    writeFileSync(join(nested, 'f.txt'), 'one\n')
    await git(nested, 'add', '.')
    await git(nested, 'commit', '-q', '-m', 'nested')
    const verified = await verify(ws)
    // The tree holds it as a gitlink; a diff that honored that `ignore = all` would not show it.
    expect(verified).toMatchObject({
      result: 'unavailable',
      snapshotCommit: null,
      detail: 'The result holds a nested repository at pkg/vendor/lib, whose files Orbit cannot check',
    })
    expect(ran).toEqual([])
    expect(await branchHead(ws)).toBe(base)
  })

  it('a submodule the base commit already holds, left as it is, does not stop the check', async () => {
    // A gitlink in the base commit, never checked out: the worktree has an empty folder where it is.
    await git(repo, 'update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},pkg/sub`)
    await git(repo, 'commit', '-q', '-m', 'submodule')
    base = await git(repo, 'rev-parse', 'HEAD')
    const ws = await workspace()
    writeFileSync(join(ws.folder, 'value.txt'), 'new\n')
    const verified = await verify(ws)
    expect(verified).toMatchObject({ result: 'passed', exitCode: 0, detail: null })
    expect(await git(ws.root, 'ls-tree', verified.inputTree!, 'pkg/sub')).toBe(`160000 commit ${'a'.repeat(40)}\tpkg/sub`)
  })
})

describe('verifyResult with a submodule', () => {
  let subSource: string
  let subCommit: string

  // A submodule the base commit records at subCommit. A new workspace leaves its folder empty; the tree keeps it as that
  // commit id and never its files, so anything in its folder is outside what a check is bound to.
  beforeEach(async () => {
    subSource = join(root, 'sub-source')
    mkdirSync(subSource)
    await git(subSource, 'init', '-q')
    writeFileSync(join(subSource, 'lib.txt'), 'lib\n')
    await git(subSource, 'add', '.')
    await git(subSource, 'commit', '-q', '-m', 'lib')
    subCommit = await git(subSource, 'rev-parse', 'HEAD')
    await git(repo, 'update-index', '--add', '--cacheinfo', `160000,${subCommit},pkg/sub`)
    await git(repo, 'commit', '-q', '-m', 'submodule')
    base = await git(repo, 'rev-parse', 'HEAD')
  })

  /** A workspace whose result passes its check, with the submodule as `fill` leaves it. */
  const result = async (fill: (sub: string) => Promise<void> | void = () => {}): Promise<Workspace> => {
    const ws = await workspace()
    writeFileSync(join(ws.folder, 'value.txt'), 'new\n')
    await fill(join(ws.folder, 'sub'))
    return ws
  }
  const checkout = async (sub: string) => void (await git(root, 'clone', '-q', subSource, sub))
  const REFUSED = 'The result has files where it keeps a submodule (pkg/sub), which Orbit cannot check'

  it('checks and commits a result whose submodule folder is left empty, keeping the submodule as recorded', async () => {
    const ws = await result()
    const verified = await verify(ws)
    expect(verified).toMatchObject({ result: 'passed', exitCode: 0, detail: null })
    expect(await git(ws.root, 'ls-tree', verified.snapshotCommit!, 'pkg/sub')).toBe(`160000 commit ${subCommit}\tpkg/sub`)
  })

  it('refuses a checked-out submodule, even one at its own commit, naming it, and never runs the check', async () => {
    const ws = await result(checkout)
    const verified = await verify(ws)
    expect(verified).toEqual({ result: 'unavailable', exitCode: null, inputTree: expect.stringMatching(/^[0-9a-f]{40}$/), snapshotCommit: null, logPath: null, detail: REFUSED })
    expect(ran).toEqual([])
    expect(await branchHead(ws)).toBe(base)
  })

  it('never runs a hook the checked-out submodule config names: Orbit runs no git inside it', async () => {
    // The worker can write a checked-out submodule's config; git reading that submodule would run its fsmonitor hook in
    // Orbit's own process, outside the fence.
    const marker = join(root, 'hook-ran')
    const hook = join(root, 'hook.sh')
    writeFileSync(hook, `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`)
    chmodSync(hook, 0o755)
    const ws = await result(async (sub) => {
      await checkout(sub)
      appendFileSync(join(sub, '.git', 'config'), `[core]\n\tfsmonitor = ${hook}\n`)
    })
    expect(await verify(ws)).toMatchObject({ result: 'unavailable', detail: REFUSED })
    expect(existsSync(marker)).toBe(false)
  })

  it('refuses loose files in the submodule folder, with no repository of their own', async () => {
    const ws = await result((sub) => writeFileSync(join(sub, 'loose.txt'), 'outside the tree\n'))
    expect(await verify(ws)).toMatchObject({ result: 'unavailable', detail: REFUSED })
    expect(ran).toEqual([])
  })

  it('refuses a file or a link in the submodule folder place', async () => {
    const asFile = await result((sub) => {
      rmSync(sub, { recursive: true })
      writeFileSync(sub, 'a file in its place\n')
    })
    expect(await verify(asFile)).toMatchObject({ result: 'unavailable', detail: REFUSED })
    const asLink = await result((sub) => {
      rmSync(sub, { recursive: true })
      mkdirSync(join(root, 'elsewhere'))
      symlinkSync(join(root, 'elsewhere'), sub)
    })
    expect(await verify(asLink)).toMatchObject({ result: 'unavailable', detail: REFUSED })
    expect(ran).toEqual([])
  })

  it('binds nothing when the check itself leaves a file in the submodule folder, and commits nothing', async () => {
    const ws = await result()
    // The check passes, and writes where the tree cannot see: its pass is bound to nothing.
    writeFileSync(join(ws.folder, 'check.sh'), 'cmp value.txt tests/expected.txt && touch sub/late.txt\n')
    const verified = await verify(ws)
    expect(verified).toMatchObject({ result: 'modified', exitCode: 0, snapshotCommit: null })
    expect(ran).toEqual([['/bin/sh', '-c', 'sh check.sh']])
    expect(await branchHead(ws)).toBe(base)
  })
})

describe('verifyResult checking a result again', () => {
  it('a result Orbit already committed passes as that snapshot, not as changing nothing', async () => {
    // A check that committed its snapshot and was cut off before its result was recorded (a quit) checks again.
    const ws = await workspace()
    writeFileSync(join(ws.folder, 'value.txt'), 'new\n')
    const first = await verify(ws)
    expect(first).toMatchObject({ result: 'passed', detail: null, snapshotCommit: expect.stringMatching(/^[0-9a-f]{40}$/) })
    const again = await verify(ws)
    expect(again).toMatchObject({ result: 'passed', detail: null, snapshotCommit: first.snapshotCommit, inputTree: first.inputTree })
    expect(await branchHead(ws)).toBe(first.snapshotCommit)
  })

  it('a result that changes nothing from the base still says so, committing nothing', async () => {
    writeFileSync(join(repo, 'pkg', 'value.txt'), 'new\n')
    await git(repo, 'commit', '-q', '-am', 'already new')
    base = await git(repo, 'rev-parse', 'HEAD')
    const ws = await workspace()
    expect(await verify(ws)).toMatchObject({ result: 'passed', snapshotCommit: null, detail: 'The result changes nothing' })
    expect(await branchHead(ws)).toBe(base)
  })
})

const TREE = expect.stringMatching(/^[0-9a-f]{40}$/)

describe('verifyResult when the check does not pass', () => {
  it('a failing check fails, commits nothing, and keeps its output and exit code in an owner-only log', async () => {
    const ws = await workspace()
    writeFileSync(join(ws.folder, 'check.sh'), 'echo out\necho err >&2\nexit 3\n')
    expect(await verify(ws)).toEqual({ result: 'failed', exitCode: 3, inputTree: TREE, snapshotCommit: null, logPath: logPath(), detail: null })
    expect(ran).toEqual([['/bin/sh', '-c', 'sh check.sh']])
    expect(readFileSync(logPath(), 'utf8')).toBe('$ sh check.sh\nout\nerr\n\n[exit 3]\n')
    expect(statSync(logPath()).mode & 0o777).toBe(0o600)
    expect(await branchHead(ws)).toBe(base)
  })

  it('with no check confirmed, says so: nothing runs, nothing is logged or committed', async () => {
    const ws = await workspace()
    writeFileSync(join(ws.folder, 'value.txt'), 'new\n')
    for (const check of ['', ' \n\t']) {
      expect(await verify(ws, [], { check })).toEqual({ result: 'unavailable', exitCode: null, inputTree: TREE, snapshotCommit: null, logPath: null, detail: 'No check was confirmed' })
    }
    expect(ran).toEqual([])
    expect(existsSync(logPath())).toBe(false)
    expect(await branchHead(ws)).toBe(base)
  })

  it('a check that could not run is unavailable, saying why, with nothing logged or committed', async () => {
    exec = 'refuse'
    const ws = await workspace()
    writeFileSync(join(ws.folder, 'value.txt'), 'new\n')
    expect(await verify(ws)).toEqual({
      result: 'unavailable',
      exitCode: null,
      inputTree: TREE,
      snapshotCommit: null,
      logPath: null,
      detail: 'The check could not run: the sandbox refused it',
    })
    expect(ran).toEqual([['/bin/sh', '-c', 'sh check.sh']])
    expect(existsSync(logPath())).toBe(false)
    expect(await branchHead(ws)).toBe(base)
  })

  it('a stop rejects with its reason, before the check starts or while it runs (ending it), logging and committing nothing', async () => {
    const ws = await workspace()
    writeFileSync(join(ws.folder, 'value.txt'), 'new\n')
    await expect(verify(ws, [], { signal: AbortSignal.abort(new Error('Stopped first')) })).rejects.toThrow('Stopped first')
    expect(ran).toEqual([])

    exec = 'hold'
    const stop = new AbortController()
    const verifying = verify(ws, [], { signal: stop.signal })
    verifying.catch(() => {})
    await waitUntil(() => expect(ran).toHaveLength(1), verifying)
    // The held check ends only on the stop's terminate: a stop that never reached it would leave this waiting.
    stop.abort(new Error('Stopped'))
    await expect(verifying).rejects.toThrow('Stopped')
    expect(existsSync(logPath())).toBe(false)
    expect(await branchHead(ws)).toBe(base)
  })
})

describe('verifyResult with new files', () => {
  it('binds untracked new files: a new file under a pinned folder refuses the result, and the check never runs', async () => {
    const ws = await workspace()
    writeFileSync(join(ws.folder, 'value.txt'), 'new\n')
    writeFileSync(join(ws.folder, 'tests', 'extra.txt'), 'gamed\n')
    expect(await git(ws.root, 'status', '--porcelain', '--untracked-files=all')).toContain('?? pkg/tests/extra.txt')
    expect(await verify(ws, ['tests'])).toEqual({
      result: 'pinned_changed',
      exitCode: null,
      inputTree: TREE,
      snapshotCommit: null,
      logPath: null,
      detail: 'Changed pinned paths: pkg/tests/extra.txt',
    })
    expect(ran).toEqual([])
    expect(await branchHead(ws)).toBe(base)
  })

  it('checks and commits untracked new files outside the pins with the result', async () => {
    const ws = await workspace()
    writeFileSync(join(ws.folder, 'value.txt'), 'new\n')
    mkdirSync(join(ws.folder, 'src'))
    writeFileSync(join(ws.folder, 'src', 'added.txt'), 'added\n')
    const verified = await verify(ws, ['tests'])
    expect(verified).toMatchObject({ result: 'passed', exitCode: 0, detail: null })
    expect(await git(ws.root, 'show', `${verified.inputTree}:pkg/src/added.txt`)).toBe('added')
    expect(await git(ws.root, 'show', `${verified.snapshotCommit}:pkg/src/added.txt`)).toBe('added')
    expect(await branchHead(ws)).toBe(verified.snapshotCommit)
  })
})

describe('commitSnapshot', () => {
  it('refuses when the branch moved after its head was read, and the branch keeps the commit it moved to', async () => {
    const ws = await workspace()
    writeFileSync(join(ws.folder, 'value.txt'), 'new\n')
    const tree = await resultTree(ws.root, [])
    // Another commit lands on the branch between the read of its head (the base) and the snapshot on top of it.
    const other = await git(ws.root, 'commit-tree', tree, '-p', base, '-m', 'meanwhile')
    await git(ws.root, 'update-ref', `refs/heads/${ws.branch}`, other)
    await expect(commitSnapshot(ws.root, ws.branch, tree, base, 'Shift: verified')).rejects.toThrow(/git update-ref failed/)
    expect(await branchHead(ws)).toBe(other)
  })

  it("runs no hook the repository's relative hooks path finds in the workspace, where the worker writes", async () => {
    // A husky repository: core.hooksPath `.husky/_` resolves inside whichever worktree git runs in, here the worker's.
    await git(repo, 'config', 'core.hooksPath', '.husky/_')
    const ws = await workspace()
    const marker = join(root, 'hook-ran')
    mkdirSync(join(ws.root, '.husky', '_'), { recursive: true })
    for (const name of ['post-index-change', 'reference-transaction']) {
      writeFileSync(join(ws.root, '.husky', '_', name), `#!/bin/sh\necho ${name} >> '${marker}'\n`)
      chmodSync(join(ws.root, '.husky', '_', name), 0o755)
    }
    writeFileSync(join(ws.folder, 'value.txt'), 'new\n')
    // The hooks are live: a plain status in the workspace runs the worker's script.
    await git(ws.root, 'status', '--porcelain')
    expect(existsSync(marker)).toBe(true)
    rmSync(marker)
    // Binding the result and committing it write an index and move refs, which run both hooks unless turned off.
    const tree = await resultTree(ws.root, [])
    const commit = await commitSnapshot(ws.root, ws.branch, tree, base, 'Shift: verified')
    expect(await branchHead(ws)).toBe(commit)
    expect(existsSync(marker)).toBe(false)
  })

  it("runs no filter the repository's config names, however the worker steers it: the result is stored as written", async () => {
    // The engineer's config names a clean filter whose command reads the work tree, and the worker writes both that script
    // and the attributes that send its files through it.
    await git(repo, 'config', 'filter.strip.clean', 'sh ./clean.sh')
    const ws = await workspace()
    const marker = join(root, 'filter-ran')
    writeFileSync(join(ws.root, 'clean.sh'), `echo ran >> '${marker}'\ncat\n`)
    writeFileSync(join(ws.root, '.gitattributes'), '*.txt filter=strip\n')
    writeFileSync(join(ws.folder, 'value.txt'), 'new\n')
    // The filter is live: a plain status in the workspace runs the worker's script.
    await git(ws.root, 'status', '--porcelain')
    expect(existsSync(marker)).toBe(true)
    rmSync(marker)
    // Binding the result stages every file again, and the snapshot's reset rehashes what changed: neither runs it.
    const tree = await resultTree(ws.root, [])
    expect(await git(ws.root, 'show', `${tree}:pkg/value.txt`)).toBe('new')
    const commit = await commitSnapshot(ws.root, ws.branch, tree, base, 'Shift: verified')
    expect(await branchHead(ws)).toBe(commit)
    expect(existsSync(marker)).toBe(false)
  })
})
