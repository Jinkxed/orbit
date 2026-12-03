// @vitest-environment node
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LSOF_TIMEOUT_MS, processExecutable } from '../../../src/main/detached'
import { sourceKeeperLaunch } from '../../../src/main/keeper/client'
import { keptClaudeArgs, parseClaudeConfig, type ClaudeKeeperConfig } from '../../../src/main/keeper/keeper'
import { keeperArgs } from '../../../src/main/keeper/mode'
import { KEEPER_FILES, keeperDir, keepersRoot, newKeeperGen, runKeepersDir } from '../../../src/main/keeper/protocol'
import { CONFIG_TIMEOUT_MS, KEEPER_ANSWER_MS, launcherRefusal, readPipedConfig, readTrustedFile } from '../../../src/main/keeper/trust'
import { QUIT_LET_GO_MS } from '../../../src/main/providers/types'
import { buildClaudeArgs } from '../../../src/main/providers/claude/args'
import { claudeBinRefusal } from '../../../src/main/providers/claude/binary'
import { killAll, shortOrbitHome } from '../../processes'

const ROOT = resolve(__dirname, '../../..')
const FAKE_BIN = join(ROOT, 'tests/fixtures/keeper/claude')
const SESSION = '0f0f0f0f-0000-4000-8000-000000000002'

let home: string
let priorHome: string | undefined
let pids: number[]

beforeEach(() => {
  priorHome = process.env['ORBIT_HOME']
  home = shortOrbitHome()
  process.env['ORBIT_HOME'] = home
  pids = []
})

afterEach(async () => {
  await killAll(pids)
  if (priorHome === undefined) delete process.env['ORBIT_HOME']
  else process.env['ORBIT_HOME'] = priorHome
  rmSync(home, { recursive: true, force: true })
})

describe("Orbit's wait for a new keeper", () => {
  it('lasts at least as long as a keeper may take before it answers (two lsof reads and its config read), and a quit holds it whole', () => {
    expect(KEEPER_ANSWER_MS).toBeGreaterThan(2 * LSOF_TIMEOUT_MS + CONFIG_TIMEOUT_MS)
    expect(QUIT_LET_GO_MS).toBeGreaterThan(KEEPER_ANSWER_MS)
  })
})

/** A config as spawnKept sends it on the keeper's stdin, its folder made as spawnKept makes it (0700 down from keepers/). */
function makeConfig(over: Partial<ClaudeKeeperConfig> & Record<string, unknown> = {}): { folder: string; cfg: ClaudeKeeperConfig; text: string } {
  const runId = randomUUID()
  const gen = newKeeperGen()
  const cfg: ClaudeKeeperConfig = {
    runId,
    gen,
    sessionId: SESSION,
    title: 'Fix login',
    bin: FAKE_BIN,
    child: { model: 'claude-opus-5-5', effort: 'high', fast: true, permissionProfile: 'auto', resume: false },
    cwd: home,
    jobsCheckMs: 60_000,
    ...over,
  }
  for (const d of [keepersRoot(), runKeepersDir(runId), keeperDir(runId, gen)]) {
    mkdirSync(d, { recursive: true })
    chmodSync(d, 0o700)
  }
  return { folder: keeperDir(runId, gen), cfg, text: JSON.stringify(cfg) }
}

/**
 * A stand-in lsof that answers for `pid` with `exe` after `delaySec` (on every call, or only the first: `once`). It is
 * run once (a warm-up call it answers at once) before it is returned: macOS checks a new executable on its first run,
 * which can take seconds under load and would count against the timeouts the tests measure.
 */
function fakeLsof(exe: string, delaySec: number, once: boolean): string {
  const path = join(home, `lsof-${randomUUID().slice(0, 8)}`)
  const mark = `${path}.called`
  const wait = once ? `if [ ! -e '${mark}' ]; then touch '${mark}'; sleep ${delaySec}; fi` : `sleep ${delaySec}`
  writeFileSync(path, `#!/bin/sh\n[ "$1" = warm ] && exit 0\n${wait}\nprintf 'p%s\\nftxt\\nn%s\\n' "$5" '${exe}'\n`, { mode: 0o755 })
  execFileSync(path, ['warm'])
  return path
}

describe('the launcher check', () => {
  const parent = (pid: number, exe: string | null) => ({ pid, executableOf: async () => exe })

  it("goes on only when the parent runs the executable the keeper's launch names, compared as real paths", async () => {
    expect(await launcherRefusal({ parent: process.execPath }, parent(process.pid, process.execPath))).toBeNull()
    // /tmp is a symlink to /private/tmp on macOS: the same file by either name.
    const link = join(home, 'node-link')
    symlinkSync(process.execPath, link)
    expect(await launcherRefusal({ parent: link }, parent(process.pid, process.execPath))).toBeNull()
  })

  it("reads the parent's real executable, not its argv[0]", async () => {
    // The kernel's record of what a process runs, whatever its command line says.
    expect(await launcherRefusal({ parent: process.execPath }, { pid: process.pid, executableOf: processExecutable })).toBeNull()
    const sleeper = spawn('/bin/sleep', ['30'], { argv0: process.execPath, stdio: 'ignore' })
    pids.push(sleeper.pid!)
    expect(await processExecutable(sleeper.pid!)).toBe('/bin/sleep')
    expect(await launcherRefusal({ parent: process.execPath }, { pid: sleeper.pid!, executableOf: processExecutable })).toMatch(/runs \/bin\/sleep, not Orbit/)
  })

  it('refuses a parent that is gone, launchd, one it cannot read, or another program, and a launch that is no keeper', async () => {
    expect(await launcherRefusal({ parent: process.execPath }, parent(1, '/sbin/launchd'))).toMatch(/pid 1\) is not running/)
    expect(await launcherRefusal({ parent: process.execPath }, parent(999_999_999, process.execPath))).toMatch(/is not running/)
    expect(await launcherRefusal({ parent: process.execPath }, parent(process.pid, null))).toMatch(/could not read what its parent/)
    expect(await launcherRefusal({ parent: process.execPath }, parent(process.pid, '/bin/zsh'))).toMatch(/runs \/bin\/zsh, not Orbit/)
    expect(await launcherRefusal({ refused: 'a packaged keeper runs only from the keeper bundle' }, parent(process.pid, process.execPath))).toMatch(/only from the keeper bundle/)
  })

  it("reads the parent's executable once more when the first read gives nothing, so one lsof timeout under load is not a refusal", async () => {
    const answers = [null, process.execPath]
    const reads: number[] = []
    const flaky = { pid: process.pid, executableOf: async (pid: number) => (reads.push(pid), answers.shift() ?? null) }
    expect(await launcherRefusal({ parent: process.execPath }, flaky)).toBeNull()
    expect(reads).toEqual([process.pid, process.pid])
    // Twice nothing is a refusal; a parent gone after the first read is not read again.
    expect(await launcherRefusal({ parent: process.execPath }, parent(process.pid, null))).toMatch(/could not read/)
  })

  it('kills an lsof that is slower than its timeout, and goes on when the retry answers in time', async () => {
    // The first call hangs past the timeout (killed, null); the second answers at once.
    const TIMEOUT = 1500
    const slowOnce = fakeLsof(process.execPath, 10, true)
    const started = Date.now()
    const viaSlowOnce = { pid: process.pid, executableOf: (pid: number) => processExecutable(pid, { lsof: slowOnce, timeoutMs: TIMEOUT }) }
    expect(await launcherRefusal({ parent: process.execPath }, viaSlowOnce)).toBeNull()
    expect(Date.now() - started).toBeGreaterThanOrEqual(TIMEOUT)
    expect(Date.now() - started).toBeLessThan(2 * TIMEOUT + 1000)
    // Always slower than the timeout: refused, after two bounded tries, not after the hang.
    const slow = fakeLsof(process.execPath, 10, false)
    const at = Date.now()
    const viaSlow = { pid: process.pid, executableOf: (pid: number) => processExecutable(pid, { lsof: slow, timeoutMs: TIMEOUT }) }
    expect(await launcherRefusal({ parent: process.execPath }, viaSlow)).toMatch(/could not read what its parent/)
    expect(Date.now() - at).toBeGreaterThanOrEqual(2 * TIMEOUT)
    expect(Date.now() - at).toBeLessThan(2 * TIMEOUT + 2000)
  }, 15_000)
})

describe('readTrustedFile (the Codex watcher titles)', () => {
  it('reads a 0600 regular file of this user, opened without following a symlink', () => {
    const path = join(home, 'titles.json')
    writeFileSync(path, '{"t":"x"}', { mode: 0o600 })
    expect(readTrustedFile(path)).toBe('{"t":"x"}')
    chmodSync(path, 0o644)
    expect(() => readTrustedFile(path)).toThrow(/mode 644, not 600/)
    const link = join(home, 'link.json')
    writeFileSync(join(home, 'planted.json'), '{}', { mode: 0o600 })
    symlinkSync(join(home, 'planted.json'), link)
    expect(() => readTrustedFile(link)).toThrow(/goes through a symlink/)
    mkdirSync(join(home, 'dir.json'), { mode: 0o700 })
    expect(() => readTrustedFile(join(home, 'dir.json'))).toThrow(/not a regular file/)
  })
})

describe('readPipedConfig', () => {
  it('reads everything up to the end of the pipe', async () => {
    const input = new PassThrough()
    const read = readPipedConfig(input)
    input.write('{"a":')
    input.end('1}')
    expect(await read).toBe('{"a":1}')
  })

  it('refuses an empty pipe, one larger than the bound, and one that never ends', async () => {
    const empty = new PassThrough()
    const none = readPipedConfig(empty)
    empty.end()
    await expect(none).rejects.toThrow(/no config came on stdin/)
    const big = new PassThrough()
    const tooBig = readPipedConfig(big, { maxBytes: 8 })
    big.write('0123456789')
    await expect(tooBig).rejects.toThrow(/over 8 bytes/)
    const open = new PassThrough()
    open.write('{')
    await expect(readPipedConfig(open, { timeoutMs: 100 })).rejects.toThrow(/did not end within 100ms/)
  })
})

describe("a claude keeper's config", () => {
  it('is for the keeper folder named on its command line, and that run and generation', () => {
    const { folder, cfg, text } = makeConfig()
    expect(parseClaudeConfig(text, folder)).toEqual(cfg)
    expect(() => parseClaudeConfig(text, undefined)).toThrow(/not the keeper folder it was started with/)
    // A config for another keeper's folder.
    const other = makeConfig()
    expect(() => parseClaudeConfig(text, other.folder)).toThrow(/not the keeper folder it was started with/)
  })

  it('takes no command line: args, or any field it does not know, make it invalid', () => {
    const { folder, cfg } = makeConfig()
    const parse = (c: Record<string, unknown>) => () => parseClaudeConfig(JSON.stringify(c), folder)
    expect(parse({ ...cfg, args: ['-c', 'echo pwned'] })).toThrow(/no field "args"/)
    expect(parse({ ...cfg, child: { ...cfg.child, args: ['--dangerously-skip-permissions'] } })).toThrow(/no field "args"/)
    const base = { model: 'claude-opus-5-5', fast: false, permissionProfile: 'auto', resume: false }
    for (const [child, reason] of [
      [{ ...base, model: '' }, /not one argument/],
      [{ ...base, model: 'claude\nopus' }, /not one argument/],
      [{ ...base, model: 'claude\0opus' }, /not one argument/],
      [{ ...base, effort: 'high\r' }, /not one argument/],
      [{ ...base, fast: 'yes' }, /needs fast/],
      [{ ...base, permissionProfile: 'yolo' }, /needs fast/],
      [{ ...base, forkFrom: '--x' }, /Cannot fork/],
      [{ ...base, forkFrom: '../escape' }, /Cannot fork/],
      [{ ...base, forkFrom: SESSION }, /Cannot fork/],
      // Each is an argv value after its flag: one starting with '-' could read as a flag of its own.
      [{ ...base, model: '--dangerously-skip-permissions' }, /starts with "-"/],
      [{ ...base, effort: '-high' }, /starts with "-"/],
      [{ ...base, tools: 'all' }, /needs fast/],
      [{ model: 'claude-opus-5-5', fast: false, permissionProfile: 'auto' }, /needs fast/],
    ] as const) {
      expect(parse({ ...cfg, child }), JSON.stringify(child)).toThrow(reason)
    }
    expect(parse({ ...cfg, sessionId: '--resume' })).toThrow(/not a session id/)
    expect(parse({ ...cfg, sessionId: '../x' })).toThrow(/not a session id/)
    expect(parse({ ...cfg, cwd: 'relative' })).toThrow(/absolute cwd/)
    expect(parse({ ...cfg, bin: 'claude' })).toThrow(/by absolute path/)
  })

  it("takes any session id the adapter's builder takes, UUID or not: a fork of a plain id runs under a keeper as it does without", () => {
    const { folder, cfg } = makeConfig({ sessionId: 'sess-new' })
    const forked = { ...cfg, child: { ...cfg.child, forkFrom: 'sess-abc' } }
    expect(parseClaudeConfig(JSON.stringify(forked), folder)).toEqual(forked)
    expect(keptClaudeArgs(forked).slice(-5)).toEqual(['--resume', 'sess-abc', '--fork-session', '--session-id', 'sess-new'])
  })

  it("builds the child's command line itself, with the adapter's builder, each value one argument after its flag", () => {
    const { cfg } = makeConfig()
    const { resume, ...run } = cfg.child
    expect(keptClaudeArgs(cfg)).toEqual(buildClaudeArgs({ ...run, runId: cfg.runId, folder: cfg.cwd, nativeRef: SESSION }, { resume }))
    expect(keptClaudeArgs(cfg)).toEqual(expect.arrayContaining(['--session-id', SESSION, '--model', 'claude-opus-5-5', '--effort', 'high']))
    expect(keptClaudeArgs({ ...cfg, child: { ...cfg.child, resume: true } })).toEqual(expect.arrayContaining(['--resume', SESSION]))
    // A value that looks like a flag never reaches the command line: the builder refuses it.
    expect(() => keptClaudeArgs({ ...cfg, child: { ...cfg.child, model: '--dangerously-skip-permissions' } })).toThrow(/starts with "-"/)
  })

  it('runs an executable by absolute path, whatever its name (a wrapper too): the rule the adapter applies too (claudeBinRefusal)', () => {
    expect(claudeBinRefusal(FAKE_BIN)).toBeNull()
    expect(claudeBinRefusal('/bin/sh')).toBeNull()
    const wrapper = join(home, 'claude-wrapper')
    writeFileSync(wrapper, '#!/bin/sh\nexec claude "$@"\n', { mode: 0o755 })
    expect(claudeBinRefusal(wrapper)).toBeNull()
    expect(claudeBinRefusal('claude')).toMatch(/by absolute path/)
    expect(claudeBinRefusal(join(home, 'nowhere', 'claude'))).toMatch(/claude not found at/)
    const plain = join(home, 'claude')
    writeFileSync(plain, '#!/bin/sh\n', { mode: 0o644 })
    expect(claudeBinRefusal(plain)).toMatch(/claude not found at/)
    mkdirSync(join(home, 'd', 'claude'), { recursive: true })
    expect(claudeBinRefusal(join(home, 'd', 'claude'))).toMatch(/claude not found at/)
  })
})

/** Starts a keeper from source as this test's own child (so its parent is this Node: the launcher check passes). */
function runSourceKeeper(folder: string, stdin: string | null): Promise<{ code: number | null; stderr: string }> {
  const { command, args } = sourceKeeperLaunch()
  const keeper = spawn(command, keeperArgs({ command, args }, 'claude', folder), { cwd: '/', env: process.env, stdio: [stdin === null ? 'ignore' : 'pipe', 'ignore', 'pipe'] })
  pids.push(keeper.pid!)
  if (stdin !== null) keeper.stdin!.end(stdin)
  let stderr = ''
  keeper.stderr!.on('data', (c: Buffer) => (stderr += c.toString()))
  return new Promise((r) => keeper.on('close', (code) => r({ code, stderr })))
}

describe('a keeper process', () => {
  it('started by something other than Orbit exits 1 before it reads its config or starts a child, saying why', async () => {
    const { folder, text } = makeConfig()
    const { command, args } = sourceKeeperLaunch()
    // A shell starts the keeper (and waits on it), so its parent runs /bin/sh, not this test's Node.
    const shell = spawn('/bin/sh', ['-c', '"$0" "$@"; exit $?', command, ...keeperArgs({ command, args }, 'claude', folder)], { cwd: '/', env: process.env, stdio: ['pipe', 'pipe', 'pipe'] })
    pids.push(shell.pid!)
    shell.stdin.end(text)
    let stderr = ''
    shell.stderr.on('data', (c: Buffer) => (stderr += c.toString()))
    const code = await new Promise<number | null>((r) => shell.on('close', r))
    expect(code).toBe(1)
    expect(stderr).toMatch(/refused to run: its parent \(pid \d+\) runs \/bin\/(sh|bash|dash), not Orbit/)
    // Nothing of the run started: no socket, no meta, no child.
    expect(existsSync(join(folder, KEEPER_FILES.meta))).toBe(false)
    expect(existsSync(join(folder, KEEPER_FILES.buffer))).toBe(false)
  }, 20_000)

  it('takes its config only from stdin: a config file in its folder is never read, and with nothing on stdin it refuses', async () => {
    const { folder, text } = makeConfig()
    // What an earlier Orbit wrote, or any process of this user could: never an order.
    writeFileSync(join(folder, 'config.json'), text, { mode: 0o600 })
    const { code, stderr } = await runSourceKeeper(folder, null)
    expect(code).toBe(1)
    expect(stderr).toMatch(/failed: no config came on stdin/)
    expect(existsSync(join(folder, KEEPER_FILES.meta))).toBe(false)
  }, 20_000)

  it('refuses a config on stdin for another keeper folder', async () => {
    const mine = makeConfig()
    const other = makeConfig()
    const refused = await runSourceKeeper(mine.folder, other.text)
    expect(refused.code).toBe(1)
    expect(refused.stderr).toMatch(/not the keeper folder it was started with/)
    expect(existsSync(join(mine.folder, KEEPER_FILES.meta))).toBe(false)
    expect(existsSync(join(other.folder, KEEPER_FILES.meta))).toBe(false)
  }, 20_000)
})
