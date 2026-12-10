import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { stoppableByKey } from '../../src/main/serial'
import { adoptTerminalEnv, readToEnd, SHELL_SCRIPT, ShellRuns, spawnLoginShell, terminalEnv, warmTerminalEnv, type ShellChild, type SpawnShell } from '../../src/main/shell'
import type { ShellRun } from '../../src/shared/shell'
import { alive, waitUntil } from '../processes'

/** A plain /bin/sh in its own group, as spawnLoginShell runs the login shell: real processes, no profile to load. */
const sh: SpawnShell = (command, cwd) => spawn('/bin/sh', ['-c', SHELL_SCRIPT, 'sh', command], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })

/**
 * The login shell runs with a profile of the test's own, never the user's: a temporary HOME (and ZDOTDIR, which zsh
 * reads its dotfiles from) whose login profile and rc file each export a mark, so the tests see that `-il` loads both,
 * and do not depend on what the user's profile loads (nvm, direnv), how long it takes or what it prints.
 */
let profileHome: string
const savedEnv = { HOME: process.env['HOME'], ZDOTDIR: process.env['ZDOTDIR'] }
beforeAll(() => {
  profileHome = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-shell-home-')))
  writeFileSync(join(profileHome, '.zprofile'), 'export ORBIT_TEST_LOGIN=1\n')
  writeFileSync(join(profileHome, '.zshrc'), 'export ORBIT_TEST_RC=1\nexport LANG=en_US.UTF-8\n')
  // bash reads only .bash_profile as an interactive login shell (a real one sources .bashrc from it); sh, ksh and dash
  // read .profile.
  for (const file of ['.bash_profile', '.profile'])
    writeFileSync(join(profileHome, file), 'export ORBIT_TEST_LOGIN=1\nexport ORBIT_TEST_RC=1\nexport LANG=en_US.UTF-8\n')
  process.env['HOME'] = profileHome
  process.env['ZDOTDIR'] = profileHome
})
afterAll(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  rmSync(profileHome, { recursive: true, force: true })
})

let dir: string
let runs: ShellRuns
let broadcasts: { key: string; shells: ShellRun[] }[]
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-shell-')))
  broadcasts = []
  runs = new ShellRuns((key, shells) => broadcasts.push({ key, shells }), sh)
})
afterEach(() => {
  runs.dispose()
  rmSync(dir, { recursive: true, force: true })
})

/** The session's command once it has ended. */
async function ended(key: string, id: string): Promise<ShellRun> {
  let run: ShellRun | undefined
  await waitUntil(() => {
    run = runs.list(key).find((r) => r.id === id)
    expect(run?.running).toBe(false)
  })
  return run!
}

describe('ShellRuns', () => {
  it("runs a command in the session's folder and keeps its output and exit code", async () => {
    const started = runs.start('run:r1', dir, 'pwd; echo out; echo err >&2')
    expect(started).toMatchObject({ command: 'pwd; echo out; echo err >&2', running: true })
    const run = await ended('run:r1', started.id)
    expect(run).toMatchObject({ stdout: `${dir}\nout\n`, stderr: 'err\n', exitCode: 0, signal: null, error: null })
    // The view hears of the command itself, finished, without re-reading the session.
    await waitUntil(() => expect(broadcasts.at(-1)).toEqual({ key: 'run:r1', shells: [run] }))
  })

  it('a failing command keeps its stderr and exit code', async () => {
    const run = await ended('run:r1', runs.start('run:r1', dir, 'definitely-not-a-command-orbit').id)
    expect(run.exitCode).toBe(127)
    expect(run.stderr).toContain('definitely-not-a-command-orbit')
  })

  it('a command that cannot start says why', async () => {
    const run = await ended('run:r1', runs.start('run:r1', join(dir, 'gone'), 'pwd').id)
    expect(run.error).toMatch(/ENOENT/)
    expect(run.exitCode).toBeNull()
  })

  it('Stop ends the whole command line: nothing after the running part runs', async () => {
    // The terminal's environment first, so the stop lands while the sleep runs rather than before the shell starts.
    await warmTerminalEnv()
    for (const spawnShell of [sh, spawnLoginShell]) {
      runs = new ShellRuns(() => {}, spawnShell)
      const started = runs.start('run:r1', dir, 'sleep 30; echo never')
      await new Promise((r) => setTimeout(r, 300))
      runs.stop('run:r1')
      const run = await ended('run:r1', started.id)
      await new Promise((r) => setTimeout(r, 300))
      expect(run.stdout).toBe('')
      expect(runs.list('run:r1')[0]!.stdout).toBe('')
      expect(run.stopped).toBe(true)
      runs.dispose()
    }
  })

  it('a Stop before the shell started ends the command at once, and it never starts', async () => {
    let release!: () => void
    runs = new ShellRuns(() => {}, async (command, cwd) => {
      await new Promise<void>((r) => (release = r))
      return sh(command, cwd)
    })
    const started = runs.start('run:r1', dir, 'echo ran > ran.txt')
    runs.stop('run:r1')
    expect(runs.list('run:r1')[0]).toMatchObject({ id: started.id, running: false, stopped: true, stdout: '' })
    release()
    await new Promise((r) => setTimeout(r, 300))
    expect(existsSync(join(dir, 'ran.txt'))).toBe(false)
  })

  it('quitting while a command waits to start means it never starts', async () => {
    let release!: () => void
    runs = new ShellRuns(() => {}, async (command, cwd) => {
      await new Promise<void>((r) => (release = r))
      return sh(command, cwd)
    })
    runs.start('run:r1', dir, 'echo ran > ran.txt')
    runs.dispose()
    release()
    await new Promise((r) => setTimeout(r, 300))
    expect(existsSync(join(dir, 'ran.txt'))).toBe(false)
  })

  it('a command ending mid-construct (a trailing backslash) still runs on its own, its status kept', async () => {
    const run = await ended('run:r1', runs.start('run:r1', dir, 'echo one \\').id)
    expect(run).toMatchObject({ stdout: 'one\n', exitCode: 0 })
  })

  it("strips colors and hyperlinks, keeping the text around and between them", async () => {
    const osc = (url: string, text: string) => `\\033]8;;${url}\\033\\\\${text}\\033]8;;\\033\\\\`
    const run = await ended('run:r1', runs.start('run:r1', dir, `printf '${osc('file:///a', 'a.txt')}\\nkeep\\n${osc('file:///b', 'b.txt')}\\n\\033[31mred\\033[0m\\n'`).id)
    expect(run.stdout).toBe('a.txt\nkeep\nb.txt\nred\n')
  })

  /** A command whose output the test writes chunk by chunk; `close` ends it. */
  async function scripted(chunks: string[]): Promise<{ id: string; close: () => void }> {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true })
    runs = new ShellRuns(() => {}, () => child as unknown as ShellChild)
    const { id } = runs.start('run:r1', dir, 'scripted')
    const tick = () => new Promise((r) => setTimeout(r, 10))
    await tick()
    for (const chunk of chunks) {
      child.stdout.write(chunk)
      await tick()
    }
    return { id, close: () => child.emit('close', 0, null) }
  }

  it('strips an escape sequence or a CRLF that output splits across chunks', async () => {
    const { id, close } = await scripted(['\x1b[3', '1mred\x1b[0m\r', '\nlink: \x1b]8;;file:///a\x1b', '\\a.txt\x1b]8;;\x1b\\\n'])
    close()
    expect((await ended('run:r1', id)).stdout).toBe('red\nlink: a.txt\n')
  })

  it('a stream that ends inside an escape sequence keeps none of it', async () => {
    const { id, close } = await scripted(['done\x1b[31'])
    close()
    expect((await ended('run:r1', id)).stdout).toBe('done')
  })

  it('a stray escape opener holds back no lines after it while the command runs', async () => {
    const { close } = await scripted(['a\x1b]junk\nline two\n'])
    expect(runs.list('run:r1')[0]!.stdout).toContain('line two\n')
    close()
  })

  it('strips the charset and other short escapes a color reset writes (tput sgr0)', async () => {
    const run = await ended('run:r1', runs.start('run:r1', dir, "printf '\\033[1mbold\\033(B\\033[m \\0337saved\\0338\\n'").id)
    expect(run.stdout).toBe('bold saved\n')
  })

  it('a command sees no arguments of its own, as in a terminal', async () => {
    const run = await ended('run:r1', runs.start('run:r1', dir, 'echo "$#:$1:$*"').id)
    expect(run.stdout).toBe('0::\n')
  })

  it('counts the commands still running across sessions, finished ones aside', async () => {
    expect(runs.activeCount()).toBe(0)
    const a = runs.start('run:r1', dir, 'sleep 30')
    runs.start('run:r2', dir, 'sleep 30')
    await ended('run:r1', runs.start('run:r1', dir, 'true').id)
    expect(runs.activeCount()).toBe(2)
    runs.stop('run:r1', a.id)
    await ended('run:r1', a.id)
    expect(runs.activeCount()).toBe(1)
  })

  it('Stop on one command leaves the others running', async () => {
    const a = runs.start('run:r1', dir, 'sleep 30')
    const b = runs.start('run:r1', dir, 'sleep 30')
    runs.stop('run:r1', b.id)
    await ended('run:r1', b.id)
    expect(runs.list('run:r1').find((r) => r.id === a.id)?.running).toBe(true)
  })

  it('Stop gives the command itself a SIGTERM to clean up, not an outright kill', async () => {
    const started = runs.start('run:r1', dir, `node -e "const fs = require('fs'); process.on('SIGTERM', () => { fs.writeFileSync('cleaned', 'yes'); process.exit(0) }); fs.writeFileSync('ready', 'yes'); setInterval(() => {}, 1000)"`)
    // Stop only once the command has its handler: a fixed wait loses that race when node is slow to start.
    await waitUntil(() => expect(existsSync(join(dir, 'ready'))).toBe(true))
    runs.stop('run:r1')
    await ended('run:r1', started.id)
    await waitUntil(() => expect(existsSync(join(dir, 'cleaned'))).toBe(true))
  }, 60_000)

  it('Stop ends a running pipeline, and the command reads as stopped', async () => {
    const started = runs.start('run:r1', dir, 'sleep 30 | cat')
    expect(runs.list('run:r1').some((r) => r.running)).toBe(true)
    runs.stop('run:r1')
    const run = await ended('run:r1', started.id)
    expect(run).toMatchObject({ exitCode: null, stopped: true })
    expect(runs.list('run:r1').some((r) => r.running)).toBe(false)
  })

  it('bounds long output, keeping its head and tail around a visible marker', async () => {
    const run = await ended('run:r1', runs.start('run:r1', dir, "printf 'HEAD'; head -c 100000 /dev/zero | tr '\\0' x; printf 'TAIL'").id)
    expect(run.stdout.length).toBeLessThan(30_100)
    expect(run.stdout.startsWith('HEADxxx')).toBe(true)
    expect(run.stdout.endsWith('xxxTAIL')).toBe(true)
    expect(run.stdout).toContain('[70008 characters truncated]')
  })

  it('the next message carries only finished commands; once sent they are gone, and running ones stay', async () => {
    const done = await ended('outside:o1', runs.start('outside:o1', dir, 'echo one').id)
    const slow = runs.start('outside:o1', dir, 'sleep 30')
    let carried: string[] = []
    const to = await runs.carry('outside:o1', async (shells) => ((carried = shells.map((r) => r.id)), 'sent'), () => false)
    expect(to).toBe('sent')
    expect(carried).toEqual([done.id])
    expect(runs.list('outside:o1').map((r) => r.id)).toEqual([slow.id])
  })

  it('takes back commands a failed message carried, ahead of the ones kept since', async () => {
    const later = await ended('run:r1', runs.start('run:r1', dir, 'echo later').id)
    const earlier = { ...later, id: 'held-1', command: 'echo earlier', stdout: 'earlier\n' }
    runs.restore('run:r1', [earlier])
    expect(runs.list('run:r1').map((r) => r.command)).toEqual(['echo earlier', 'echo later'])
    // Broadcasts are throttled (OUTPUT_BROADCAST_MS): the last one comes a moment later.
    await waitUntil(() => expect(broadcasts.at(-1)?.shells.map((r) => r.id)).toEqual(['held-1', later.id]))
  })

  it('a refused send keeps its commands, unless the session recorded them first', async () => {
    const done = await ended('run:r1', runs.start('run:r1', dir, 'echo one').id)
    const refuse = (err: Error) => async () => Promise.reject(err)
    const recorded = (err: unknown) => (err as Error).message === 'recorded'
    await expect(runs.carry('run:r1', refuse(new Error('busy')), recorded)).rejects.toThrow('busy')
    expect(runs.list('run:r1').map((r) => r.id)).toEqual([done.id])
    await expect(runs.carry('run:r1', refuse(new Error('recorded')), recorded)).rejects.toThrow('recorded')
    expect(runs.list('run:r1')).toEqual([])
  })
})

describe('terminalEnv', () => {
  afterEach(() => vi.unstubAllEnvs())

  it("reads a login shell's environment without the session ties or the artifact tools, which are the sessions' own", async () => {
    vi.stubEnv('CLAUDECODE', '1')
    vi.stubEnv('CLAUDE_CODE_ARTIFACT', '1')
    vi.stubEnv('ORBIT_PROBE_KEPT', 'yes')
    const env = await terminalEnv('/bin/sh')
    expect(env['ORBIT_PROBE_KEPT']).toBe('yes')
    expect(env['CLAUDECODE']).toBeUndefined()
    expect(env['CLAUDE_CODE_ARTIFACT']).toBeUndefined()
  })
})

describe('adoptTerminalEnv', () => {
  /** Every variable these tests read or their shell sets, cleared first and restored after each test. */
  const TOUCHED = [
    'PATH', 'HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'ANTHROPIC_API_KEY', 'NVM_DIR', 'LANG', 'TMPDIR', 'ELECTRON_RUN_AS_NODE',
    'CHROME_HEADLESS', 'NODE_OPTIONS', 'PWD', 'OLDPWD', 'SHLVL', '_', 'TERM_SESSION_ID', 'ORBIT_HOME', 'ORBIT_SMOKE',
    'ORBIT_CLAUDE_BIN', 'ORBIT_GEMINI_BIN',
  ]
  beforeEach(() => {
    for (const name of TOUCHED) vi.stubEnv(name, undefined)
    vi.stubEnv('PATH', '/usr/bin:/bin:/usr/sbin:/sbin')
    vi.stubEnv('LANG', 'C')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.useRealTimers()
  })

  it("makes the terminal's environment Orbit's own: PATH, and what the profile sets for the CLIs and Orbit's paths", async () => {
    const log = vi.fn()
    await adoptTerminalEnv(
      async () => ({
        PATH: '/Users/chad/.local/bin:/opt/homebrew/bin:/usr/bin:/bin',
        HOME: '/Users/chad',
        CLAUDE_CONFIG_DIR: '/Users/chad/.claude-work',
        CODEX_HOME: '/Users/chad/.codex-work',
        ANTHROPIC_API_KEY: 'placeholder-key',
        NVM_DIR: '/Users/chad/.nvm',
        LANG: 'en_US.UTF-8',
        TMPDIR: '/var/folders/placeholder/T/',
      }),
      log,
    )
    expect(process.env).toMatchObject({
      PATH: '/Users/chad/.local/bin:/opt/homebrew/bin:/usr/bin:/bin',
      CLAUDE_CONFIG_DIR: '/Users/chad/.claude-work',
      CODEX_HOME: '/Users/chad/.codex-work',
      ANTHROPIC_API_KEY: 'placeholder-key',
      NVM_DIR: '/Users/chad/.nvm',
      LANG: 'en_US.UTF-8',
      TMPDIR: '/var/folders/placeholder/T/',
    })
    expect(log).not.toHaveBeenCalled()
  })

  it("takes none of Electron's, Chromium's or the probe shell's own, nor what the launch already decided", async () => {
    vi.stubEnv('ORBIT_CLAUDE_BIN', '/launch/claude')
    await adoptTerminalEnv(async () => ({
      PATH: '/shell/bin',
      ELECTRON_RUN_AS_NODE: '1',
      CHROME_HEADLESS: '1',
      NODE_OPTIONS: '--require /x.js',
      PWD: '/shell/pwd',
      OLDPWD: '/shell/old',
      SHLVL: '3',
      _: '/usr/bin/env',
      TERM_SESSION_ID: 'w0t0p0:placeholder',
      ORBIT_HOME: '/shell/orbit-home',
      ORBIT_SMOKE: '1',
      // An ORBIT_* the launch already has stays; one it lacks comes from the shell like any other variable.
      ORBIT_CLAUDE_BIN: '/shell/claude',
      ORBIT_GEMINI_BIN: '/shell/agy',
    }))
    expect(process.env['PATH']).toBe('/shell/bin')
    for (const name of ['ELECTRON_RUN_AS_NODE', 'CHROME_HEADLESS', 'NODE_OPTIONS', 'PWD', 'OLDPWD', 'SHLVL', '_', 'TERM_SESSION_ID', 'ORBIT_HOME', 'ORBIT_SMOKE']) {
      expect(process.env[name], name).toBeUndefined()
    }
    expect(process.env['ORBIT_CLAUDE_BIN']).toBe('/launch/claude')
    expect(process.env['ORBIT_GEMINI_BIN']).toBe('/shell/agy')
  })

  it("puts ~/.local/bin after the terminal's PATH when it exists there and the PATH lacks it (the Claude installer edits no profile)", async () => {
    const home = mkdtempSync(join(tmpdir(), 'orbit-home-'))
    try {
      const localBin = join(home, '.local', 'bin')
      // No ~/.local/bin yet: PATH is the terminal's as it is.
      await adoptTerminalEnv(async () => ({ PATH: '/opt/homebrew/bin:/usr/bin', HOME: home }))
      expect(process.env['PATH']).toBe('/opt/homebrew/bin:/usr/bin')
      mkdirSync(localBin, { recursive: true })
      await adoptTerminalEnv(async () => ({ PATH: '/opt/homebrew/bin:/usr/bin', HOME: home }))
      expect(process.env['PATH']).toBe(`/opt/homebrew/bin:/usr/bin:${localBin}`)
      // Already on the terminal's PATH: its place there is kept, not added again.
      await adoptTerminalEnv(async () => ({ PATH: `${localBin}:/usr/bin`, HOME: home }))
      expect(process.env['PATH']).toBe(`${localBin}:/usr/bin`)
      // A read that fails keeps the launch's PATH, which gains it too: Finder's PATH never has it.
      vi.stubEnv('HOME', home)
      await adoptTerminalEnv(() => Promise.reject(new Error('no shell')), () => {})
      expect(process.env['PATH']).toBe(`${localBin}:/usr/bin`)
      vi.stubEnv('PATH', '/usr/bin:/bin')
      await adoptTerminalEnv(() => Promise.reject(new Error('no shell')), () => {})
      expect(process.env['PATH']).toBe(`/usr/bin:/bin:${localBin}`)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('removes nothing the launch had', async () => {
    await adoptTerminalEnv(async () => ({ PATH: '/shell/bin' }))
    expect(process.env['LANG']).toBe('C')
  })

  it('keeps the launch environment, saying why, when the shell cannot be read or sets no PATH', async () => {
    const log = vi.fn()
    await adoptTerminalEnv(() => Promise.reject(new Error("Orbit could not read your shell's environment: it printed none")), log)
    await adoptTerminalEnv(async () => ({ HOME: '/Users/chad', LANG: 'en_US.UTF-8' }), log)
    expect(process.env['PATH']).toBe('/usr/bin:/bin:/usr/sbin:/sbin')
    expect(process.env['LANG']).toBe('C')
    expect(log.mock.calls).toEqual([
      ["[orbit] keeping the launch environment (PATH /usr/bin:/bin:/usr/sbin:/sbin): Orbit could not read your shell's environment: it printed none"],
      ['[orbit] keeping the launch environment (PATH /usr/bin:/bin:/usr/sbin:/sbin): your shell set no PATH'],
    ])
  })

  it('stops waiting on a shell that never answers, and a late answer changes nothing', async () => {
    vi.useFakeTimers()
    const log = vi.fn()
    let answer: (env: Record<string, string>) => void = () => {}
    const adopted = adoptTerminalEnv(() => new Promise((resolve) => (answer = resolve)), log, 1000)
    await vi.advanceTimersByTimeAsync(1000)
    await adopted
    expect(log).toHaveBeenCalledWith('[orbit] keeping the launch environment (PATH /usr/bin:/bin:/usr/sbin:/sbin): your shell gave no environment within 1s')
    answer({ PATH: '/late/bin', LANG: 'en_US.UTF-8' })
    await Promise.resolve()
    expect(process.env['PATH']).toBe('/usr/bin:/bin:/usr/sbin:/sbin')
    expect(process.env['LANG']).toBe('C')
  })
})

describe('spawnLoginShell', () => {
  afterEach(() => vi.unstubAllEnvs())

  it("runs the command in Chad's login shell, in the folder given, with what his login profile and rc file set", async () => {
    runs = new ShellRuns(() => {}, spawnLoginShell)
    const terminal = await warmTerminalEnv()
    // Read as the terminal starts: interactive and login, so both the login profile and the rc file ran.
    expect(terminal).toMatchObject({ HOME: profileHome, ORBIT_TEST_LOGIN: '1', ORBIT_TEST_RC: '1', LANG: 'en_US.UTF-8' })
    expect(terminal['PATH']).toContain('/usr/bin')
    const run = await ended('run:r1', runs.start('run:r1', dir, 'pwd; echo "$PATH"; echo "${LANG-unset}:${ORBIT_TEST_RC-unset}"').id)
    expect(run.exitCode).toBe(0)
    const [cwd, path, set] = run.stdout.split('\n')
    expect(cwd).toBe(dir)
    // The terminal's environment as it is: its PATH not reordered by a login profile, and what the profile set.
    expect(path).toBe(terminal['PATH'])
    expect(set).toBe('en_US.UTF-8:1')
  })

  it("gives a session's `!` command the artifact tools, as the session has them, and an installer's command none", async () => {
    vi.stubEnv('CLAUDE_CODE_ARTIFACT', undefined)
    /** What a command run by `make()` sees of the variable. */
    const artifacts = async (make: () => ShellRuns) => {
      runs.dispose()
      runs = make()
      return (await ended('run:r1', runs.start('run:r1', dir, 'echo "${CLAUDE_CODE_ARTIFACT-unset}"').id)).stdout
    }
    expect(await artifacts(() => new ShellRuns(() => {}))).toBe('1\n')
    expect(await artifacts(() => new ShellRuns(() => {}, spawnLoginShell))).toBe('unset\n')
  })

  it('names the command line after the shell and gives it no arguments, as a terminal does', async () => {
    runs = new ShellRuns(() => {}, spawnLoginShell)
    const run = await ended('run:r1', runs.start('run:r1', dir, 'echo "$0:$#:$1"').id)
    expect(run.stdout).toMatch(/^(zsh|bash|sh|ksh|dash):0:\n$/)
  })
})

describe('readToEnd with a Stop', () => {
  it("the quit's stopAll kills a stoppable run's whole process group, and the run answers Stopped-style at once", async () => {
    const agentRuns = stoppableByKey<string>()
    // A detached shell (its own group) that starts a child in the background and keeps running, as an installer does.
    const child = sh('sleep 60 & echo "$!"; sleep 60', dir) as ShellChild
    const ran = agentRuns.run('install:claude', (stop) => readToEnd(child, stop))
    let printed = ''
    child.stdout.on('data', (chunk: string) => (printed += chunk))
    await waitUntil(() => expect(printed).toMatch(/^\d+\n/), ran)
    const sleeper = Number(printed.trim())
    expect(alive(child.pid!)).toBe(true)
    expect(alive(sleeper)).toBe(true)
    agentRuns.stopAll()
    expect(await ran).toEqual({ code: null, output: `${sleeper}\n` })
    await waitUntil(() => expect([alive(child.pid!), alive(sleeper)]).toEqual([false, false]))
  })
})
