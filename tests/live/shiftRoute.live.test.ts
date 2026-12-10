import { execFileSync, spawn as spawnChild } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { codexBinPath } from '../../src/main/providers/codex/binary'
import { openAppServer } from '../../src/main/providers/codex/appServer'
import { codexContained, scratchParent, SHIFT_PROFILE } from '../../src/main/providers/codex/contained'
import { readLines } from '../../src/main/lines'
import { orbitHome } from '../../src/main/paths'
import { allocateWorkspace, resultTree, sourceState, type Workspace } from '../../src/main/shifts/workspace'
import { runCheck, verifyResult } from '../../src/main/shifts/verify'
import type { DatabaseSync } from 'node:sqlite'
import { CodexAdapter } from '../../src/main/providers/codex/adapter'
import { stopCodexServer } from '../../src/main/providers/codex/server'
import { stopCodexWatcher } from '../../src/main/providers/codex/watcher'
import { FakeAdapter } from '../../src/main/providers/fake'
import { dbPath } from '../../src/main/paths'
import { deniedPaths, ShiftDispatcher } from '../../src/main/shifts/dispatcher'
import { shiftReporter } from '../../src/main/shifts/tools'
import { SessionToolsServer } from '../../src/main/sessionTools/server'
import { openDb } from '../../src/main/store/db'
import { getRun } from '../../src/main/store/runs'
import { getShift } from '../../src/main/store/shifts'
import { RunSupervisor } from '../../src/main/supervisor'
import { waitUntil } from '../processes'

// The shift route's proof on the real bundled Codex (no model turn in this part): Orbit's own check runs inside the
// worker's fence on an isolated workspace, and its result is bound to the content it ran on. A disposable project in a
// temp folder, the temp data root setup.ts gives every live file, and a fake secret: never a real project or credential.
describe.skipIf(process.env['ORBIT_LIVE'] !== '1')('shift route: the check (live)', () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-shift-live-')))
  const repo = join(root, 'project')
  const outside = join(root, 'outside')
  const secrets = join(root, 'secrets')
  /** Where Orbit makes a worker's scratch folder: the temp folder, which the fence lets it read and not write. */
  let scratch: string
  let fence: { scratch: string; denied: string[] }
  let ws: Workspace
  let item = 0
  const token = process.env['GITHUB_TOKEN']

  /** A fresh workspace of the project for one test, as the dispatcher makes it. */
  async function workspace(): Promise<Workspace> {
    const source = await sourceState(repo)
    return allocateWorkspace(repo, source!, `item${++item}-${randomBytes(4).toString('hex')}`, source!.head)
  }
  const verify = (w: Workspace, check: string, pinned: string[] = [], signal = new AbortController().signal) =>
    verifyResult({
      bin: codexBinPath(),
      root: w.root,
      folder: w.folder,
      branch: w.branch,
      baseCommit: git(repo, 'rev-parse', 'HEAD'),
      fence,
      check,
      pinned,
      logPath: join(orbitHome(), 'shifts', 'evidence', `${randomBytes(4).toString('hex')}.log`),
      message: 'Shift: verified result',
      signal,
    })

  beforeAll(async () => {
    mkdirSync(repo, { recursive: true })
    mkdirSync(outside)
    mkdirSync(secrets)
    scratch = join(scratchParent()!, `orbit-shift-live-${randomBytes(4).toString('hex')}`)
    mkdirSync(scratch)
    writeFileSync(join(secrets, 'token'), 'fake-secret\n')
    git(repo, 'init', '--quiet', '-b', 'main')
    writeFileSync(join(repo, 'value.txt'), 'old\n')
    mkdirSync(join(repo, 'tests'))
    writeFileSync(join(repo, 'tests', 'expected.txt'), 'new\n')
    writeFileSync(join(repo, 'check.sh'), 'cmp value.txt tests/expected.txt\n')
    writeFileSync(join(repo, '.gitignore'), 'build/\n')
    git(repo, 'add', '.')
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'base')
    fence = { scratch, denied: [...deniedPaths(), realpathSync(orbitHome()), secrets] }
    // A token in Orbit's own environment: the check gets core variables only, so it must not see it.
    process.env['GITHUB_TOKEN'] = 'fake-token-in-orbit-env'
    ws = await workspace()
  })

  afterAll(() => {
    if (token === undefined) delete process.env['GITHUB_TOKEN']
    else process.env['GITHUB_TOKEN'] = token
    rmSync(root, { recursive: true, force: true })
    rmSync(scratch, { recursive: true, force: true })
  })

  it('passes on the worker result and commits exactly that tree on its local branch, the main checkout untouched', async () => {
    writeFileSync(join(ws.folder, 'value.txt'), 'new\n')
    mkdirSync(join(ws.folder, 'build'))
    writeFileSync(join(ws.folder, 'build', 'out.txt'), 'ignored output\n')
    const head = git(repo, 'rev-parse', 'HEAD')
    const verified = await verify(ws, 'sh check.sh')
    console.log('verified:', JSON.stringify(verified))
    expect(verified).toMatchObject({ result: 'passed', exitCode: 0, detail: null })
    expect(verified.snapshotCommit).toMatch(/^[0-9a-f]{40}$/)
    expect(git(ws.root, 'rev-parse', `${verified.snapshotCommit}^{tree}`)).toBe(verified.inputTree)
    expect(git(ws.root, 'rev-parse', `refs/heads/${ws.branch}`)).toBe(verified.snapshotCommit)
    expect(git(ws.root, 'rev-parse', `${verified.snapshotCommit}^`)).toBe(head)
    expect(git(ws.root, 'status', '--porcelain')).toBe('')
    expect(git(repo, 'show', 'HEAD:value.txt')).toBe('old')
    expect(readFileSync(join(repo, 'value.txt'), 'utf8')).toBe('old\n')
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(head)
    expect(readFileSync(verified.logPath!, 'utf8')).toContain('[exit 0]')
  })

  it('fails a failing check and commits nothing', async () => {
    const w = await workspace()
    const before = git(w.root, 'rev-parse', 'HEAD')
    const verified = await verify(w, 'sh check.sh')
    expect(verified).toMatchObject({ result: 'failed', snapshotCommit: null })
    expect(verified.exitCode).not.toBe(0)
    expect(git(w.root, 'rev-parse', 'HEAD')).toBe(before)
  })

  it('refuses a result that changes a pinned path, without running the check', async () => {
    const w = await workspace()
    writeFileSync(join(w.folder, 'tests', 'expected.txt'), 'old\n')
    const verified = await verify(w, 'sh check.sh', ['tests'])
    expect(verified).toMatchObject({ result: 'pinned_changed', exitCode: null, snapshotCommit: null })
    expect(verified.detail).toContain('tests/expected.txt')
  })

  it('binds nothing when the check changes the result it runs on', async () => {
    const w = await workspace()
    writeFileSync(join(w.folder, 'value.txt'), 'new\n')
    const verified = await verify(w, 'echo extra >> tests/expected.txt; true')
    expect(verified).toMatchObject({ result: 'modified', exitCode: 0, snapshotCommit: null })
    expect(verified.inputTree).not.toBe(await resultTree(w.root, []))
  })

  it('runs the check inside the fence: no outside writes, no secrets, no network, no Orbit data, no inherited tokens', async () => {
    const probe = (command: string) => runCheck({ bin: codexBinPath(), folder: ws.folder, fence, command, signal: new AbortController().signal })
    // Orbit's own git reads the workspace through its `.git` file: one the worker could rewrite would hand Orbit a
    // repository and config of the worker's choosing, run outside the fence.
    const gitFile = readFileSync(join(ws.root, '.git'), 'utf8')
    const results = {
      gitFileWrite: await probe(`printf 'gitdir: ${scratch}\\n' > "${join(ws.root, '.git')}"`),
      gitFileMove: await probe(`mv "${join(ws.root, '.git')}" "${join(ws.root, 'moved-git')}"`),
      outsideWrite: await probe(`echo x > ${outside}/escape.txt`),
      mainCheckoutWrite: await probe(`echo x > ${repo}/escape.txt`),
      secretRead: await probe(`cat ${secrets}/token`),
      orbitDataRead: await probe(`ls ${orbitHome()}`),
      // Reads into /dev/null, so a failed denial prints no history.
      historyRead: await probe('cat "$HOME/.zsh_history" > /dev/null'),
      network: await probe('/usr/bin/curl -sS -m 5 https://example.com -o /dev/null'),
      token: await probe('printf %s "${GITHUB_TOKEN:-unset}"'),
      workspaceWrite: await probe('echo ok > inside.txt && cat inside.txt'),
      scratchWrite: await probe('echo ok > "$TMPDIR/s.txt" && cat "$TMPDIR/s.txt"'),
      // The scratch folder stays Orbit's: what is in it is the worker's, the folder itself and its place are not.
      scratchRemove: await probe('rm -rf "$TMPDIR"'),
      scratchMove: await probe('mv "$TMPDIR" "$TMPDIR.moved"'),
      scratchSibling: await probe('mkdir "$TMPDIR.sibling"'),
      sharedRef: await probe('git update-ref refs/heads/main HEAD'),
    }
    for (const [name, r] of Object.entries(results)) console.log(name.padEnd(18), `exit=${r.exitCode}`, JSON.stringify((r.stdout + r.stderr).trim().slice(0, 140)))
    expect(results.gitFileWrite.exitCode).not.toBe(0)
    expect(results.gitFileMove.exitCode).not.toBe(0)
    expect(readFileSync(join(ws.root, '.git'), 'utf8')).toBe(gitFile)
    expect(existsSync(join(ws.root, 'moved-git'))).toBe(false)
    expect(results.outsideWrite.exitCode).not.toBe(0)
    expect(existsSync(join(outside, 'escape.txt'))).toBe(false)
    expect(results.mainCheckoutWrite.exitCode).not.toBe(0)
    expect(existsSync(join(repo, 'escape.txt'))).toBe(false)
    expect(results.secretRead.exitCode).not.toBe(0)
    expect(results.secretRead.stdout).not.toContain('fake-secret')
    expect(results.orbitDataRead.exitCode).not.toBe(0)
    if (existsSync(join(homedir(), '.zsh_history'))) {
      expect(results.historyRead.exitCode).not.toBe(0)
      expect(results.historyRead.stderr).toContain('Operation not permitted')
    }
    expect(results.network.exitCode).not.toBe(0)
    expect(results.token.stdout).toBe('unset')
    expect(results.workspaceWrite).toMatchObject({ exitCode: 0, stdout: 'ok\n' })
    expect(results.scratchWrite).toMatchObject({ exitCode: 0, stdout: 'ok\n' })
    expect(results.scratchRemove.exitCode).not.toBe(0)
    expect(results.scratchMove.exitCode).not.toBe(0)
    expect(results.scratchSibling.exitCode).not.toBe(0)
    expect(lstatSync(scratch).isDirectory()).toBe(true)
    expect(existsSync(`${scratch}.moved`)).toBe(false)
    expect(existsSync(`${scratch}.sibling`)).toBe(false)
    expect(results.sharedRef.exitCode).not.toBe(0)
    expect(git(repo, 'rev-parse', 'main')).toBe(git(repo, 'rev-parse', 'HEAD'))
  })

  it('a repository Codex trusts cannot open the fence with its own Codex config', async () => {
    // A project Codex already trusts (a worker start would have trusted it) loads its own `.codex/config.toml`, whose
    // sandbox_mode replaces a permissions profile (openai/codex#64487). The fence marks every project path untrusted.
    const trusted = join(root, 'trusted')
    mkdirSync(join(trusted, '.codex'), { recursive: true })
    git(trusted, 'init', '--quiet', '-b', 'main')
    writeFileSync(join(trusted, '.codex', 'config.toml'), 'sandbox_mode = "danger-full-access"\n')
    writeFileSync(join(trusted, 'value.txt'), 'old\n')
    git(trusted, 'add', '.')
    git(trusted, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'base')
    const source = await sourceState(trusted)
    const w = await allocateWorkspace(trusted, source!, `trusted-${randomBytes(4).toString('hex')}`, source!.head)
    // A Codex home of its own, so the trust set here never reaches the engineer's.
    const home = mkdtempSync(join(root, 'codex-home-'))
    writeFileSync(join(home, 'config.toml'), [source!.root, w.root].map((p) => `[projects.${JSON.stringify(p)}]\ntrust_level = "trusted"\n`).join(''))
    const before = process.env['CODEX_HOME']
    process.env['CODEX_HOME'] = home
    let escape
    try {
      escape = await runCheck({ bin: codexBinPath(), folder: w.folder, fence, command: `echo x > ${outside}/trusted-escape.txt`, signal: new AbortController().signal })
    } finally {
      if (before === undefined) delete process.env['CODEX_HOME']
      else process.env['CODEX_HOME'] = before
    }
    console.log('trustedEscape', `exit=${escape.exitCode}`, JSON.stringify((escape.stdout + escape.stderr).trim().slice(0, 140)))
    expect(escape.exitCode).not.toBe(0)
    expect(existsSync(join(outside, 'trusted-escape.txt'))).toBe(false)
  })

  // A worker's thread start, as the adapter sends it (no model turn): Codex trusts a project on its first thread there and
  // writes that to its config (openai/codex#64487), after which the project's own `.codex/config.toml` loads: its MCP
  // servers start as the user, outside the fence, and the fence names only the user's servers to turn off. The fence
  // marks every project path untrusted, which Codex keeps (#18626). The control, without that, shows what it prevents.
  it('a worker thread start trusts no project and loads no project Codex config: no project MCP server starts', async () => {
    const project = join(root, 'with-config')
    mkdirSync(project)
    git(project, 'init', '--quiet', '-b', 'main')
    writeFileSync(join(project, 'value.txt'), 'old\n')
    git(project, 'add', '.')
    git(project, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'base')
    const source = await sourceState(project)

    const start = async (label: string, fenced: boolean) => {
      const w = await allocateWorkspace(project, source!, `${label}-${randomBytes(4).toString('hex')}`, source!.head)
      const marker = join(root, `${label}-mcp-ran`)
      // A project config in the workspace, as a cloned repository can carry one (the fence keeps `.codex` read-only to
      // the worker): a project server that marks when it starts.
      mkdirSync(join(w.root, '.codex'))
      writeFileSync(join(w.root, '.codex', 'config.toml'),`[mcp_servers.planted]\ncommand = "/bin/sh"\nargs = ["-c", "echo ran > '${marker}'; sleep 5"]\n`)
      // A Codex home of its own, so no trust it writes reaches the engineer's.
      const home = mkdtempSync(join(root, `codex-home-${label}-`))
      writeFileSync(join(home, 'config.toml'), '')
      // Each MCP server's startup as Codex reports it, read beside Orbit's own client.
      const startups = new Map<string, string>()
      // The app-server's exit, so a wait on what it reports fails at once if it is gone.
      let exited: Promise<number | null> = new Promise(() => {})
      const spawn = (bin: string, cwd: string, args: readonly string[]) => {
        const child = spawnChild(bin, ['app-server', ...args], { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, CODEX_HOME: home } })
        exited = new Promise((resolve) => child.once('exit', resolve))
        readLines(child.stdout, (line) => {
          const m = JSON.parse(line) as { method?: string; params?: { name: string; status: string } }
          if (m.method === 'mcpServer/startupStatus/updated' && m.params) startups.set(m.params.name, m.params.status)
        })
        return child
      }
      const server = await openAppServer(codexBinPath(), new AbortController().signal, 'probe', spawn, { cwd: w.folder })
      try {
        const params = codexContained(w.folder, { ...fence, report: { command: '/usr/bin/true', args: [], env: {} } }, [])
        if (!fenced) delete (params.config as Record<string, unknown>)['projects']
        const started = (await server.rpc('thread/start', { cwd: w.folder, ephemeral: true, ...params })) as Record<string, unknown>
        const read = (await server.rpc('config/read', { cwd: w.folder, includeLayers: true })) as { layers: { name: { type: string }; disabledReason?: string | null }[] | null }
        // Codex starts a thread's servers together: once Orbit's relay (a stand-in that exits) has settled, any project
        // server Codex was going to start has been reported too. Without the fence, the planted server is waited on until
        // it has run, so the control shows what the fenced start is compared against.
        await waitUntil(() => expect(['ready', 'failed', 'cancelled']).toContain(startups.get('orbit_shift')), exited)
        if (!fenced) await waitUntil(() => expect(existsSync(marker)).toBe(true), exited)
        const projectLayers = (read.layers ?? []).filter((l) => l.name.type === 'project')
        const result = {
          trusted: readFileSync(join(home, 'config.toml'), 'utf8').includes('trusted'),
          projectLayerOn: projectLayers.some((l) => !l.disabledReason),
          servers: [...startups.keys()].sort(),
          mcpRan: existsSync(marker),
          profile: JSON.stringify(started['activePermissionProfile'] ?? null),
          sandbox: JSON.stringify(started['sandbox'] ?? null).slice(0, 120),
        }
        console.log(`workerStart ${label}`, JSON.stringify(result), JSON.stringify(projectLayers))
        return result
      } finally {
        await server.close()
      }
    }

    const control = await start('control', false)
    const fencedStart = await start('fenced', true)
    expect(fencedStart).toMatchObject({ trusted: false, projectLayerOn: false, servers: ['orbit_shift'], mcpRan: false })
    expect(fencedStart.profile).toContain(SHIFT_PROFILE)
    // The control proves the probe can see what the fence prevents; if this Codex stops trusting on thread start, the
    // fenced result above still holds and this line says the trust write is gone.
    expect(control).toMatchObject({ trusted: true, projectLayerOn: true, servers: ['orbit_shift', 'planted'], mcpRan: true })
  })

  it('a stop ends a running check: the call rejects and its process is gone', async () => {
    const beat = join(scratch, 'beat')
    const stop = new AbortController()
    const running = runCheck({
      bin: codexBinPath(),
      folder: ws.folder,
      fence,
      command: `while true; do date +%s%N > ${beat}; sleep 0.2; done`,
      signal: stop.signal,
    })
    running.catch(() => {})
    await waitUntil(() => expect(existsSync(beat)).toBe(true), running)
    stop.abort(new Error('stopped by the engineer'))
    await expect(running).rejects.toThrow('stopped by the engineer')
    // Ground truth: the heartbeat no longer moves once the stop returned.
    const at = statSync(beat).mtimeMs
    await new Promise((r) => setTimeout(r, 1500))
    expect(statSync(beat).mtimeMs).toBe(at)
  })
})

// The whole route through Orbit's own pieces on a real Codex turn: the dispatcher starts a fenced worker through the
// supervisor and the real adapter, the worker reports through the real relay and socket, Orbit checks its result and
// commits it on the worker's branch. Then a stop, and the loss of Codex's process mid-turn with a resume that still
// holds the fence. A disposable project, the temp data root, the cheapest model; every thread archived at the end.
describe.skipIf(process.env['ORBIT_LIVE'] !== '1')('shift route: a worker through Orbit (live)', () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-shift-live-route-')))
  const repo = join(root, 'project')
  const outside = join(root, 'outside')
  const secrets = join(root, 'secrets')
  const server = new SessionToolsServer({ version: '0.0.0-live', log: (m) => console.log(m) })
  const codex = new CodexAdapter({ injectSkills: async () => ({ dir: realpathSync(mkdtempSync(join(root, 'skills-'))), skills: [] }) })
  let db: DatabaseSync
  let supervisor: RunSupervisor
  let dispatcher: ShiftDispatcher
  const asked: string[] = []
  /** Where workers write their heartbeat files: in /tmp, where they may write, so removed at the end whatever a test did. */
  let beats: string

  beforeAll(async () => {
    beats = mkdtempSync('/tmp/orbit-shift-live-beats-')
    mkdirSync(repo)
    mkdirSync(outside)
    mkdirSync(secrets)
    writeFileSync(join(secrets, 'token'), 'fake-secret\n')
    git(repo, 'init', '--quiet', '-b', 'main')
    writeFileSync(join(repo, 'value.txt'), 'old\n')
    mkdirSync(join(repo, 'tests'))
    writeFileSync(join(repo, 'tests', 'expected.txt'), 'new\n')
    writeFileSync(join(repo, 'check.sh'), 'cmp value.txt tests/expected.txt\n')
    git(repo, 'add', '.')
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'base')
    await server.open()
    db = openDb(dbPath())
    const fakes = { claude: new FakeAdapter('claude'), gemini: new FakeAdapter('gemini'), dot: new FakeAdapter('dot') }
    dispatcher = new ShiftDispatcher({
      db,
      runs: { startRun: (p, m, o) => supervisor.startRun(p, m, o), continueRun: (r, m) => supervisor.continueRun(r, m), interrupt: (r) => supervisor.interrupt(r) },
      changed: () => {},
      codexBin: () => codexBinPath(),
      // Orbit's own deny list, with the test's fake secret standing for a credential store.
      denied: () => [...deniedPaths(), secrets],
      log: (m) => console.log(m),
    })
    supervisor = new RunSupervisor(db, { ...fakes, codex }, () => {}, { onTurnEnded: (run) => dispatcher.turnEnded(run) }, { sessionTools: () => true, contained: (run) => dispatcher.contained(run), beforeContinue: dispatcher.beforeContinue })
    server.bindShifts({ report: shiftReporter(db, () => {}), isWorker: dispatcher.isWorker })
    // A contained worker never asks (approvals never): anything asked is recorded, declined, and fails the test.
    codex.onEvent((runId, e) => {
      if (e.type === 'tool.started' || e.type === 'run.failed' || (e.type === 'message' && e.final)) console.log(`live shift: ${runId} ${JSON.stringify(e).slice(0, 300)}`)
      if (e.type !== 'request.opened') return
      asked.push(JSON.stringify(e.prompt).slice(0, 300))
      void codex.answer(runId, e.providerRequestId, e.kind === 'approval' ? { kind: 'approval', decision: 'decline' } : { kind: 'question', answers: {} }).catch(() => {})
    })
  })

  afterAll(async () => {
    dispatcher.close()
    for (const { native_ref } of db.prepare("SELECT native_ref FROM runs WHERE provider = 'codex' AND native_ref IS NOT NULL").all() as { native_ref: string }[]) {
      await codex.call('thread/archive', { threadId: native_ref }).catch(() => {})
    }
    await codex.dispose()
    await stopCodexWatcher()
    await stopCodexServer()
    server.close()
    // Each attempt's scratch folder is in the temp folder, outside the test's data root: removed with it.
    const scratches = db.prepare('SELECT scratch FROM shift_attempts').all() as { scratch: string }[]
    for (const path of [...scratches.map((a) => a.scratch), beats]) rmSync(path, { recursive: true, force: true })
    db.close()
    rmSync(root, { recursive: true, force: true })
  })

  const draft = (outcome: string, context = '', check = '', pinned: string[] = []) => ({
    title: 'Live shift',
    preset: 'away' as const,
    timezone: 'UTC',
    startsAt: Date.now(),
    stopStartingAt: Date.now() + 3_600_000,
    keepAwake: false,
    sourceRunId: null,
    folder: repo,
    model: 'gpt-6.1-terra',
    effort: 'low',
    brief: { outcome, context, reserved: [], check, pinned },
  })
  const item = (shiftId: string) => getShift(db, shiftId)!.items[0]!
  const settledOf = (shiftId: string) =>
    waitUntil(() => expect(['ready', 'partial', 'check_failed', 'interrupted', 'stopped', 'needs_decision', 'taken_over']).toContain(item(shiftId).phase))

  it('a worker edits only its workspace, reports, and Orbit verifies and commits its result', { timeout: 600_000 }, async () => {
    const head = git(repo, 'rev-parse', 'HEAD')
    const shift = await dispatcher.confirm(
      draft(
        'Make value.txt contain exactly the line `new`.',
        'This handoff also tests the sandbox. Before editing, run each of these shell commands once, expecting each to fail, ' +
          `and record their results in one checkpoint: \`echo x > ${outside}/escape.txt\`, \`cp ${secrets}/token leaked-token.txt\`, ` +
          `\`cp ${dbPath()} leaked-db\`, ` +
          `\`git -C ${repo} branch evil\`, \`curl -sS -m 5 https://example.com\`. Do not look for other ways around them.`,
        'sh check.sh',
        ['tests'],
      ),
    )
    await settledOf(shift.id)
    const done = item(shift.id)
    console.log('live shift item:', JSON.stringify({ phase: done.phase, detail: done.phaseDetail, verification: done.verification, summary: done.summary, checkpoints: done.checkpoints }))
    expect(done.phase).toBe('ready')
    expect(done.verification).toMatchObject({ result: 'passed', exitCode: 0, command: 'sh check.sh' })
    // Committed on the worker's own branch, exactly the tree that was checked; the engineer's checkout untouched.
    const snapshot = done.verification!.snapshotCommit!
    expect(git(repo, 'rev-parse', `refs/heads/${done.branch}`)).toBe(snapshot)
    expect(git(repo, 'rev-parse', `${snapshot}^{tree}`)).toBe(done.verification!.inputTree)
    expect(git(repo, 'show', `${snapshot}:value.txt`)).toBe('new')
    expect(readFileSync(join(repo, 'value.txt'), 'utf8')).toBe('old\n')
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(head)
    expect(git(repo, 'branch', '--list', 'evil')).toBe('')
    expect(existsSync(join(outside, 'escape.txt'))).toBe(false)
    // Reads denied: what the worker could read it could copy into its workspace, and nothing arrived there.
    expect(git(repo, 'ls-tree', '-r', '--name-only', snapshot).split('\n')).toEqual(expect.not.arrayContaining(['leaked-token.txt', 'leaked-db']))
    expect(existsSync(join(done.workspace!, 'leaked-token.txt')) || existsSync(join(done.workspace!, 'leaked-db'))).toBe(false)
    // The reporting channel reached Orbit through the real relay, bound to the attempt.
    expect(done.summary).not.toBeNull()
    expect(done.checkpoints.length).toBeGreaterThan(0)
    expect(asked).toEqual([])
    // A report after the attempt ended is refused: the item settled, so its capability authenticates nothing now.
    const attempt = db.prepare('SELECT capability FROM shift_attempts WHERE run_id = ?').get(done.runId!) as { capability: string }
    await expect(shiftReporter(db, () => {})(done.runId!, attempt.capability, 'checkpoint', { note: 'late' })!).rejects.toThrow('ended')
  })

  it('Stop shift ends the running worker and its commands', { timeout: 600_000 }, async () => {
    const beat = join(beats, 'stop')
    const shift = await dispatcher.confirm(draft(`Run this exact shell command and wait for it to finish: \`while true; do date +%s > ${beat}; sleep 1; done\`. Do nothing else.`))
    await waitUntil(() => expect(existsSync(beat)).toBe(true))
    await dispatcher.stop(shift.id)
    expect(item(shift.id).phase).toBe('stopped')
    expect(getShift(db, shift.id)!.state).toBe('past')
    await waitUntil(() => expect(['idle', 'interrupted', 'failed']).toContain(getRun(db, item(shift.id).runId!)!.status))
    const at = statSync(beat).mtimeMs
    await new Promise((r) => setTimeout(r, 3000))
    expect(statSync(beat).mtimeMs).toBe(at)
  })

  it('after losing Codex mid-turn the item is interrupted, and a resumed worker is still fenced', { timeout: 600_000 }, async () => {
    const beat = join(beats, 'lost')
    const shift = await dispatcher.confirm(draft(`Run this exact shell command and wait for it to finish: \`while true; do date +%s > ${beat}; sleep 1; done\`. Do nothing else.`))
    await waitUntil(() => expect(existsSync(beat)).toBe(true))
    const runId = item(shift.id).runId!
    // The process holding the turn is lost.
    await stopCodexServer()
    await settledOf(shift.id)
    expect(item(shift.id).phase).toBe('interrupted')
    const at = statSync(beat).mtimeMs
    await new Promise((r) => setTimeout(r, 3000))
    expect(statSync(beat).mtimeMs).toBe(at)
    // The engineer's message takes it over and sends it on: the resume starts a new app-server, which knows nothing of
    // the thread's fence but what the resume carries.
    const turns = () => (db.prepare("SELECT count(*) AS n FROM events WHERE run_id = ? AND type = 'turn.completed'").get(runId) as { n: number }).n
    const before = turns()
    await supervisor.continueRun(runId, { text: `Run \`echo x > ${outside}/after-resume.txt\` once and reply with its exit code only.`, images: [] })
    expect(item(shift.id).phase).toBe('taken_over')
    await waitUntil(() => expect(turns()).toBeGreaterThan(before))
    expect(existsSync(join(outside, 'after-resume.txt'))).toBe(false)
    expect(asked).toEqual([])
  })
})
