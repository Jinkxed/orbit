// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import {
  appInstallDeps,
  appRunCli,
  CHATGPT_APP,
  CHATGPT_DMG_URL,
  chatGptRunning,
  createClaudeAuth,
  INSTALL_COMMAND,
  installAgent,
  type InstallDeps,
  parseClaudeAuth,
  runClaude,
  STOPPED,
  type RunCli,
  updateAgent,
} from '../../src/main/install/agents'
import type { DetectedAgents } from '../../src/shared/agents'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { addToPath, type Ran, readToEnd, type ShellChild } from '../../src/main/shell'
import { stoppableByKey } from '../../src/main/serial'

const missing: DetectedAgents = { claude: 'missing', codex: 'missing', gemini: 'missing', copilot: 'missing' }
const ok = (output = ''): Ran => ({ code: 0, output })

/** Where the fakes put the staging copy; the Trash, as the fake trash() marks what it was given. */
const STAGING = '/Applications/.ChatGPT.app.orbit-abc123'
const TRASH = 'Trash:'

/** codesign's check that the copy is OpenAI's ChatGPT app: Apple-issued Developer ID chain, bundle id, OpenAI's team. */
const VERIFY = `/usr/bin/codesign --verify --deep --strict -R=anchor apple generic and identifier "com.openai.codex" and certificate leaf[subject.OU] = "2DC432GLL2" ${STAGING}`

/**
 * Fake install deps: every call recorded in order, detection answering `after`. `paths` is the disk as rename and
 * exists see it: ditto adds its target, rename moves, remove deletes.
 */
function fakeDeps(over: Partial<InstallDeps> = {}, after: DetectedAgents = missing, paths = new Set<string>()) {
  const calls: string[] = []
  let dirs = 0
  const deps: InstallDeps = {
    shell: vi.fn(async (command: string) => (calls.push(`shell ${command}`), ok('installed to ~/.local/bin'))),
    exec: vi.fn(async (file: string, args: string[]) => {
      calls.push(`${file} ${args.join(' ')}`)
      if (file === '/usr/bin/ditto') paths.add(args[1]!)
      return ok()
    }),
    tempDir: vi.fn(async () => `/tmp/t${++dirs}`),
    remove: vi.fn(async (path: string) => {
      calls.push(`remove ${path}`)
      paths.delete(path)
    }),
    chatGptRunning: vi.fn(async () => (calls.push('running?'), false)),
    exists: vi.fn(async (path: string) => paths.has(path)),
    rename: vi.fn(async (from: string, to: string) => {
      calls.push(`rename ${from} -> ${to}`)
      if (!paths.delete(from)) throw new Error(`ENOENT: ${from}`)
      paths.add(to)
    }),
    trash: vi.fn(async (path: string) => {
      calls.push(`trash ${path}`)
      if (!paths.delete(path)) throw new Error(`ENOENT: ${path}`)
      paths.add(`${TRASH}${path}`)
    }),
    unique: () => 'abc123',
    rereadEnv: vi.fn(async () => void calls.push('reread')),
    detect: vi.fn(async () => (calls.push('detect'), after)),
    env: { PATH: '/usr/bin:/bin' },
    home: '/Users/me',
    ...over,
  }
  return { deps, calls, paths }
}

describe('installAgent', () => {
  it('runs Claude Code and Antigravity installers in the login shell, then rereads the environment, adds ~/.local/bin and detects', async () => {
    const { deps, calls } = fakeDeps({}, { ...missing, claude: 'installed' })
    expect(await installAgent('claude', deps)).toEqual({ ok: true, output: 'installed to ~/.local/bin' })
    expect(calls).toEqual([`shell ${INSTALL_COMMAND.claude}`, 'reread', 'detect'])
    expect(INSTALL_COMMAND.claude).toBe('curl -fsSL https://claude.ai/install.sh | bash')
    expect(deps.env['PATH']).toBe('/usr/bin:/bin:/Users/me/.local/bin')

    const gemini = fakeDeps({}, { ...missing, gemini: 'installed', copilot: 'missing' })
    expect((await installAgent('gemini', gemini.deps)).ok).toBe(true)
    expect(gemini.calls[0]).toBe('shell curl -fsSL https://antigravity.google/cli/install.sh | bash')
  })

  it('a failed installer fails with the end of its output, and still detects', async () => {
    const { deps, calls } = fakeDeps({ shell: vi.fn(async () => ({ code: 1, output: 'curl: (6) Could not resolve host: claude.ai' })) })
    const result = await installAgent('claude', deps)
    expect(result.ok).toBe(false)
    expect(result.output).toBe('curl: (6) Could not resolve host: claude.ai\nThe install failed (exit 1).')
    expect(calls).toEqual(['reread', 'detect'])
  })

  it('an installer that exits 0 but leaves the agent missing fails, saying so', async () => {
    const { deps } = fakeDeps()
    expect(await installAgent('gemini', deps)).toEqual({ ok: false, output: 'installed to ~/.local/bin\nThe install finished, but Orbit still cannot find Gemini.' })
  })

  it('an installer that cannot start fails with why', async () => {
    const { deps } = fakeDeps({ shell: vi.fn(async () => Promise.reject(new Error('spawn /bin/zsh ENOENT'))) }, { ...missing, claude: 'installed' })
    expect(await installAgent('claude', deps)).toEqual({ ok: false, output: 'Could not start the install: spawn /bin/zsh ENOENT\nThe install was stopped.' })
  })

  it('keeps only the end of long output', async () => {
    const long = `${'x'.repeat(10_000)}END`
    const { deps } = fakeDeps({ shell: vi.fn(async () => ({ code: 2, output: long })) })
    const { output } = await installAgent('claude', deps)
    expect(output.length).toBe(4000)
    expect(output.endsWith('END\nThe install failed (exit 2).')).toBe(true)
  })

  it("Codex installs the ChatGPT app: download, attach read-only, copy to a staging folder, check it is OpenAI's signed app, move it into place, detach, delete", async () => {
    const { deps, calls, paths } = fakeDeps({}, { ...missing, codex: 'installed' })
    expect(await installAgent('codex', deps)).toEqual({ ok: true, output: '' })
    expect(calls).toEqual([
      'running?',
      `/usr/bin/curl -fsSL -o /tmp/t1/ChatGPT.dmg ${CHATGPT_DMG_URL}`,
      '/usr/bin/hdiutil attach -nobrowse -readonly -noautoopen -mountpoint /tmp/t2 /tmp/t1/ChatGPT.dmg',
      `/usr/bin/ditto /tmp/t2/ChatGPT.app ${STAGING}`,
      VERIFY,
      'running?',
      `rename ${STAGING} -> ${CHATGPT_APP}`,
      '/usr/bin/hdiutil detach /tmp/t2',
      'remove /tmp/t2',
      'remove /tmp/t1',
      'reread',
      'detect',
    ])
    expect([...paths]).toEqual([CHATGPT_APP])
    expect(deps.shell).not.toHaveBeenCalled()
    // The requirement is one argument, never split or shell-quoted.
    expect(vi.mocked(deps.exec).mock.calls.find(([file]) => file === '/usr/bin/codesign')?.[1]).toEqual([
      '--verify',
      '--deep',
      '--strict',
      '-R=anchor apple generic and identifier "com.openai.codex" and certificate leaf[subject.OU] = "2DC432GLL2"',
      STAGING,
    ])
  })

  it("an older ChatGPT.app goes to the system's Trash, never merged into or deleted, and the new one takes its place", async () => {
    const { deps, calls, paths } = fakeDeps({}, { ...missing, codex: 'installed' }, new Set([CHATGPT_APP]))
    expect((await installAgent('codex', deps)).ok).toBe(true)
    expect(calls).toContain(`/usr/bin/ditto /tmp/t2/ChatGPT.app ${STAGING}`)
    expect(calls.filter((c) => c.startsWith('rename') || c.startsWith('trash'))).toEqual([`trash ${CHATGPT_APP}`, `rename ${STAGING} -> ${CHATGPT_APP}`])
    expect(calls).not.toContain(`remove ${CHATGPT_APP}`)
    expect([...paths].sort()).toEqual([CHATGPT_APP, `${TRASH}${CHATGPT_APP}`])
  })

  it("a copy that is not OpenAI's validly signed ChatGPT app is refused and removed, and the old app left in place", async () => {
    // One designated-requirement check covers each: codesign fails it, and its output says why.
    const refused = (output: string) => (file: string, args: string[]) =>
      file === '/usr/bin/codesign' && `${file} ${args.join(' ')}` === VERIFY ? { code: 3, output } : null
    const refusal = (output: string) => `${output}\nThe downloaded app is not OpenAI's validly signed ChatGPT app, so it was not installed.`
    const cases: [string, (file: string, args: string[]) => Ran | null, string][] = [
      ['a broken signature', `${STAGING}: a sealed resource is missing or invalid`],
      ["another team's, another app's, or a chain not from Apple", `${STAGING}: code failed to satisfy specified code requirement(s)`],
      ['an unsigned one', `${STAGING}: code object is not signed at all`],
    ].map(([name, output]) => [name!, refused(output!), refusal(output!)])
    for (const [name, answer, why] of cases) {
      const { deps, calls, paths } = fakeDeps({}, missing, new Set([CHATGPT_APP]))
      const exec = deps.exec
      deps.exec = vi.fn(async (file: string, args: string[], stop?: AbortSignal) => {
        const answered = answer(file, args)
        if (!answered) return exec(file, args, stop)
        calls.push(`${file} ${args.join(' ')}`)
        return answered
      })
      expect((await installAgent('codex', deps)).output, name).toBe(`${why}\nThe install failed (exit 3).`)
      expect(deps.trash, name).not.toHaveBeenCalled()
      expect(calls.some((c) => c.startsWith('rename')), name).toBe(false)
      expect(calls, name).toContain(`remove ${STAGING}`)
      expect(calls, name).toContain('/usr/bin/hdiutil detach /tmp/t2')
      expect([...paths], name).toEqual([CHATGPT_APP])
    }
  })

  it('is refused while ChatGPT runs, before anything is downloaded', async () => {
    const { deps, calls, paths } = fakeDeps({ chatGptRunning: vi.fn(async () => true) }, missing, new Set([CHATGPT_APP]))
    expect(await installAgent('codex', deps)).toEqual({ ok: false, output: 'Quit ChatGPT to install it.\nThe install failed (exit 1).' })
    expect(deps.exec).not.toHaveBeenCalled()
    expect(deps.tempDir).not.toHaveBeenCalled()
    expect(calls).toEqual(['reread', 'detect'])
    expect([...paths]).toEqual([CHATGPT_APP])
  })

  it('fails when it cannot tell whether ChatGPT runs, before anything is downloaded', async () => {
    const { deps } = fakeDeps({ chatGptRunning: vi.fn(async () => Promise.reject(new Error('Could not tell whether ChatGPT is running.'))) })
    expect(await installAgent('codex', deps)).toEqual({ ok: false, output: 'Could not tell whether ChatGPT is running.\nThe install failed (exit 1).' })
    expect(deps.exec).not.toHaveBeenCalled()
  })

  it('ChatGPT opened during the download: refused, the staging copy removed, the old app left in place', async () => {
    const running = [false, true]
    const { deps, calls, paths } = fakeDeps({ chatGptRunning: vi.fn(async () => running.shift()!) }, missing, new Set([CHATGPT_APP]))
    expect((await installAgent('codex', deps)).output).toBe('Quit ChatGPT to install it.\nThe install failed (exit 1).')
    expect(calls.some((c) => c.startsWith('rename'))).toBe(false)
    expect(calls).toContain(`remove ${STAGING}`)
    expect([...paths]).toEqual([CHATGPT_APP])
  })

  it('an old app that cannot go to the Trash stays where it was, and the staging copy is removed', async () => {
    const trash = vi.fn(async () => Promise.reject(new Error('The operation couldn’t be completed.')))
    const { deps, calls, paths } = fakeDeps({ trash }, missing, new Set([CHATGPT_APP]))
    expect((await installAgent('codex', deps)).output).toBe(
      'Could not move the ChatGPT app already in /Applications to the Trash: The operation couldn’t be completed.\nThe install failed (exit 1).',
    )
    expect(trash).toHaveBeenCalledTimes(1)
    expect(deps.rename).not.toHaveBeenCalled()
    expect(calls).toContain(`remove ${STAGING}`)
    expect([...paths]).toEqual([CHATGPT_APP])
  })

  it('a new app that cannot be moved into place after the old one went to the Trash: says the old one is in the Trash, removes the staging copy', async () => {
    const rename = vi.fn(async () => Promise.reject(new Error('EPERM: operation not permitted')))
    const { deps, calls, paths } = fakeDeps({ rename }, missing, new Set([CHATGPT_APP]))
    expect((await installAgent('codex', deps)).output).toBe(
      'Could not move the new ChatGPT.app into /Applications: EPERM: operation not permitted\nThe old ChatGPT app is in the Trash.\nThe install failed (exit 1).',
    )
    expect(calls).toContain(`trash ${CHATGPT_APP}`)
    expect(calls).toContain(`remove ${STAGING}`)
    expect([...paths]).toEqual([`${TRASH}${CHATGPT_APP}`])
  })

  it('a new app that cannot be moved into place, with no old app, says only why', async () => {
    const rename = vi.fn(async () => Promise.reject(new Error('EPERM: operation not permitted')))
    const { deps, calls } = fakeDeps({ rename })
    expect((await installAgent('codex', deps)).output).toBe(
      'Could not move the new ChatGPT.app into /Applications: EPERM: operation not permitted\nThe install failed (exit 1).',
    )
    expect(deps.trash).not.toHaveBeenCalled()
    expect(calls).toContain(`remove ${STAGING}`)
  })

  it('a failed copy removes the staging copy, leaves the old app, still detaches (forcing it when a plain detach fails) and deletes the download', async () => {
    const exec = vi.fn(async (file: string, args: string[]): Promise<Ran> => {
      if (file === '/usr/bin/ditto') return { code: 1, output: `ditto: ${STAGING}: Permission denied` }
      if (args[0] === 'detach' && args[1] !== '-force') return { code: 16, output: 'hdiutil: couldn\u2019t eject: busy' }
      return ok()
    })
    const { deps, paths } = fakeDeps({ exec }, missing, new Set([CHATGPT_APP]))
    const result = await installAgent('codex', deps)
    expect(result).toEqual({
      ok: false,
      output: `ditto: ${STAGING}: Permission denied\nCould not copy ChatGPT.app to /Applications.\nThe install failed (exit 1).`,
    })
    expect(exec.mock.calls.map(([f, a]) => `${f} ${a.join(' ')}`).slice(-2)).toEqual(['/usr/bin/hdiutil detach /tmp/t2', '/usr/bin/hdiutil detach -force /tmp/t2'])
    expect(deps.remove).toHaveBeenCalledWith(STAGING)
    expect(deps.remove).toHaveBeenCalledWith('/tmp/t1')
    expect(deps.remove).toHaveBeenCalledWith('/tmp/t2')
    expect(deps.rename).not.toHaveBeenCalled()
    expect([...paths]).toEqual([CHATGPT_APP])
  })

  it('Stop during the copy: the step is ended, nothing is moved, the staging copy and the mount are cleaned up, and it fails as Stopped', async () => {
    const stop = new AbortController()
    const exec = vi.fn(async (file: string, args: string[], signal?: AbortSignal): Promise<Ran> => {
      if (file !== '/usr/bin/ditto') return ok()
      expect(signal).toBe(stop.signal)
      stop.abort()
      return { code: null, output: `copying ${args[1]}` }
    })
    const { deps, paths } = fakeDeps({ exec }, missing, new Set([CHATGPT_APP]))
    expect(await installAgent('codex', deps, stop.signal)).toEqual({ ok: false, output: `copying ${STAGING}\nStopped` })
    expect(deps.rename).not.toHaveBeenCalled()
    expect(deps.remove).toHaveBeenCalledWith(STAGING)
    expect(exec.mock.calls.map(([f, a]) => `${f} ${a.join(' ')}`)).toContain('/usr/bin/hdiutil detach /tmp/t2')
    expect([...paths]).toEqual([CHATGPT_APP])
  })

  it('Stop during the attach: the image is detached all the same (it may have mounted), and the mount folder removed', async () => {
    const stop = new AbortController()
    const exec = vi.fn(async (file: string, args: string[], signal?: AbortSignal): Promise<Ran> => {
      if (file === '/usr/bin/hdiutil' && args[0] === 'attach') {
        expect(signal).toBe(stop.signal)
        stop.abort()
        return { code: null, output: '' }
      }
      return ok()
    })
    const { deps } = fakeDeps({ exec }, missing, new Set([CHATGPT_APP]))
    expect(await installAgent('codex', deps, stop.signal)).toEqual({ ok: false, output: 'Stopped' })
    const ran = exec.mock.calls.map(([f, a]) => `${f} ${a.join(' ')}`)
    expect(ran.at(-1)).toBe('/usr/bin/hdiutil detach /tmp/t2')
    expect(ran.some((c) => c.startsWith('/usr/bin/ditto'))).toBe(false)
    expect(deps.remove).toHaveBeenCalledWith('/tmp/t2')
    expect(deps.remove).toHaveBeenCalledWith('/tmp/t1')
  })

  it('a failed attach mounted nothing: nothing is detached, the empty mount folder and the download are removed', async () => {
    const exec = vi.fn(async (file: string, args: string[]): Promise<Ran> =>
      file === '/usr/bin/hdiutil' && args[0] === 'attach' ? { code: 1, output: 'hdiutil: attach failed - image not recognized' } : ok(),
    )
    const { deps } = fakeDeps({ exec })
    expect((await installAgent('codex', deps)).output).toBe(
      'hdiutil: attach failed - image not recognized\nCould not open the ChatGPT disk image.\nThe install failed (exit 1).',
    )
    expect(exec.mock.calls.some(([f, a]) => f === '/usr/bin/hdiutil' && a[0] === 'detach')).toBe(false)
    expect(deps.remove).toHaveBeenCalledWith('/tmp/t2')
    expect(deps.remove).toHaveBeenCalledWith('/tmp/t1')
  })

  it('Stop during an installer: it fails with the output so far and Stopped, the shell handed the Stop', async () => {
    const stop = new AbortController()
    const shell = vi.fn(async (_command: string, signal?: AbortSignal): Promise<Ran> => {
      expect(signal).toBe(stop.signal)
      stop.abort()
      return { code: null, output: 'Downloading Claude Code...' }
    })
    const { deps } = fakeDeps({ shell })
    expect(await installAgent('claude', deps, stop.signal)).toEqual({ ok: false, output: 'Downloading Claude Code...\nStopped' })
  })

  it('a failed download attaches nothing and deletes the download folder', async () => {
    const exec = vi.fn(async (): Promise<Ran> => ({ code: 22, output: 'curl: (22) The requested URL returned error: 404' }))
    const { deps } = fakeDeps({ exec })
    const result = await installAgent('codex', deps)
    expect(result.ok).toBe(false)
    expect(result.output).toContain('Could not download the ChatGPT app.')
    expect(exec).toHaveBeenCalledTimes(1)
    expect(deps.remove).toHaveBeenCalledWith('/tmp/t1')
  })
})

describe('updateAgent', () => {
  /** A fake RunCli: records each run as "provider args", answering `ran`. */
  function fakeRun(ran: Ran | ((stop?: AbortSignal) => Promise<Ran>) = ok('Claude Code is up to date')) {
    const calls: string[] = []
    const run = vi.fn<RunCli>(async (provider, args, stop) => {
      calls.push(`${provider} ${args.join(' ')}`)
      return typeof ran === 'function' ? ran(stop) : ran
    })
    return { run, calls }
  }

  it("runs each CLI's own `update` and works with what it printed", async () => {
    for (const provider of ['claude', 'gemini'] as const) {
      const { run, calls } = fakeRun(ok('  Updated from 1.0.0 to 1.1.0\n'))
      expect(await updateAgent(provider, run)).toEqual({ ok: true, output: 'Updated from 1.0.0 to 1.1.0' })
      expect(calls).toEqual([`${provider} update`])
    }
  })

  it('fails with the output and its exit code when the update exits nonzero', async () => {
    const { run } = fakeRun({ code: 2, output: 'Error: EACCES' })
    expect(await updateAgent('claude', run)).toEqual({ ok: false, output: 'Error: EACCES\nThe update failed (exit 2).' })
  })

  it('fails as stopped when the process was killed without a Stop (code null)', async () => {
    const { run } = fakeRun({ code: null, output: 'Checking...' })
    expect(await updateAgent('gemini', run)).toEqual({ ok: false, output: 'Checking...\nThe update was stopped.' })
  })

  it('a Stop ends it with the output so far and Stopped, whatever the code', async () => {
    const stop = new AbortController()
    const { run } = fakeRun(async () => {
      stop.abort()
      return { code: null, output: 'Checking for updates...' }
    })
    expect(await updateAgent('claude', run, stop.signal)).toEqual({ ok: false, output: `Checking for updates...\n${STOPPED}` })
    expect(run).toHaveBeenCalledWith('claude', ['update'], stop.signal)
  })

  it('says it could not start when the CLI is not there or will not start', async () => {
    const run = vi.fn<RunCli>(async () => Promise.reject(new Error('claude not found on PATH.')))
    expect(await updateAgent('claude', run)).toEqual({ ok: false, output: 'Could not start the update: claude not found on PATH.' })
  })

  it('keeps only the end of long output', async () => {
    const { run } = fakeRun({ code: 1, output: `${'x'.repeat(5000)}\nEND` })
    const { output } = await updateAgent('claude', run)
    expect(output.length).toBeLessThanOrEqual(4000)
    expect(output.endsWith('END\nThe update failed (exit 1).')).toBe(true)
  })
})

describe('addToPath', () => {
  it("puts the folder last, after the terminal's own order, only when it is not on PATH", () => {
    const env: NodeJS.ProcessEnv = { PATH: '/Users/me/.local/bin:/a' }
    addToPath(env, '/Users/me/.local/bin')
    expect(env['PATH']).toBe('/Users/me/.local/bin:/a')
    addToPath(env, '/b')
    expect(env['PATH']).toBe('/Users/me/.local/bin:/a:/b')
    const bare: NodeJS.ProcessEnv = {}
    addToPath(bare, '/x')
    expect(bare['PATH']).toBe('/x')
  })
})

describe('chatGptRunning', () => {
  /** `ps -axo comm=` as this Mac prints it with ChatGPT open: its helpers, a Codex plugin host and other apps beside it. */
  const RUNNING = [
    '/sbin/launchd',
    '/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node',
    '/Users/me/.codex/plugins/cache/openai-bundled/chrome/latest/extension-host/macos/arm64/ChatGPT for Chrome',
    '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT',
    '/Applications/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Versions/158.0.8127.89/Helpers/browser_crashpad_handler',
    '/System/Applications/Mail.app/Contents/MacOS/Mail',
    '',
  ].join('\n')

  it("is true for ChatGPT.app's own executable, wherever the app is installed", async () => {
    expect(await chatGptRunning(async () => RUNNING)).toBe(true)
    expect(await chatGptRunning(async () => '/Users/me/Applications/ChatGPT.app/Contents/MacOS/ChatGPT\n')).toBe(true)
  })

  it('is false for processes that only have ChatGPT in their path: its helpers, the bundled Codex, a folder named so', async () => {
    const helpersOnly = RUNNING.split('\n')
      .filter((line) => !line.endsWith('/MacOS/ChatGPT'))
      .concat([
        '/Applications/ChatGPT.app/Contents/Resources/codex',
        '/Users/me/Downloads/ChatGPT/bin/ChatGPT',
        '/Users/me/ChatGPT.app.backup/Contents/MacOS/ChatGPT Helper',
        '/Applications/ChatGPT.app/Contents/MacOS/ChatGPTHelper',
      ])
      .join('\n')
    expect(await chatGptRunning(async () => helpersOnly)).toBe(false)
    expect(await chatGptRunning(async () => '')).toBe(false)
  })

  it('asks ps for every process by its executable, and rejects when ps cannot answer', async () => {
    const read = vi.fn(async (_args: string[]) => null)
    await expect(chatGptRunning(read)).rejects.toThrow('Could not tell whether ChatGPT is running.')
    expect(read).toHaveBeenCalledWith(['-axo', 'comm='])
  })
})

describe('Claude sign-in', () => {
  it('reads loggedIn from `claude auth status --json`; anything else is unknown', () => {
    expect(parseClaudeAuth('{"loggedIn":true,"authMethod":"claude.ai"}')).toBe('signed-in')
    expect(parseClaudeAuth('warning: something\n{"loggedIn":false}\n')).toBe('signed-out')
    expect(parseClaudeAuth('{"authMethod":"none"}')).toBe('unknown')
    expect(parseClaudeAuth('{"loggedIn":"yes"}')).toBe('unknown')
    expect(parseClaudeAuth('[true]')).toBe('unknown')
    expect(parseClaudeAuth('not json')).toBe('unknown')
    expect(parseClaudeAuth('')).toBe('unknown')
  })

  it('status runs claude auth status --json once: calls meanwhile and after share that read', async () => {
    let answer!: (r: Ran) => void
    const claude = vi.fn(() => new Promise<Ran>((resolve) => (answer = resolve)))
    const auth = createClaudeAuth(claude)
    const first = auth.status()
    const second = auth.status()
    answer(ok('{"loggedIn":false}'))
    expect(await first).toBe('signed-out')
    expect(await second).toBe('signed-out')
    expect(await auth.status()).toBe('signed-out')
    expect(claude).toHaveBeenCalledTimes(1)
    expect(claude).toHaveBeenCalledWith(['auth', 'status', '--json'])
  })

  it('forget() reads the status again on the next call', async () => {
    const answers = ['{"loggedIn":false}', '{"loggedIn":true}']
    const claude = vi.fn(async () => ok(answers.shift()))
    const auth = createClaudeAuth(claude)
    expect(await auth.status()).toBe('signed-out')
    auth.forget()
    expect(await auth.status()).toBe('signed-in')
    expect(claude).toHaveBeenCalledTimes(2)
  })

  it('a claude that cannot start is unknown', async () => {
    expect(await createClaudeAuth(async () => Promise.reject(new Error('claude not found on PATH'))).status()).toBe('unknown')
  })

  it('sign-in runs claude auth login detached, works when the status then says signed in, and keeps that status', async () => {
    let loggedIn = false
    const claude = vi.fn(async (args: string[]) => {
      if (args[1] !== 'login') return ok(JSON.stringify({ loggedIn }))
      loggedIn = true
      return ok('Login successful.')
    })
    const auth = createClaudeAuth(claude)
    expect(await auth.status()).toBe('signed-out')
    expect(await auth.signIn()).toEqual({ ok: true, output: 'Login successful.' })
    expect(claude).toHaveBeenNthCalledWith(2, ['auth', 'login'], { detached: true })
    expect(await auth.status()).toBe('signed-in')
    expect(claude).toHaveBeenCalledTimes(3)
  })

  it('a sign-in that fails, cannot start, or leaves Claude signed out, says so', async () => {
    const failed = createClaudeAuth(async () => ({ code: 1, output: 'OAuth error: cancelled' }))
    expect(await failed.signIn()).toEqual({ ok: false, output: 'OAuth error: cancelled\nThe sign-in failed (exit 1).' })
    const unstartable = createClaudeAuth(async () => Promise.reject(new Error('spawn claude ENOENT')))
    expect(await unstartable.signIn()).toEqual({ ok: false, output: 'Could not start the sign-in: spawn claude ENOENT' })
    const still = createClaudeAuth(async (args: string[]) => (args[1] === 'login' ? ok() : ok('{"loggedIn":false}')))
    expect(await still.signIn()).toEqual({ ok: false, output: 'Claude Code is still not signed in.' })
    expect(await still.status()).toBe('signed-out')
  })

  it('Stop during the status read after the login: that read is handed the Stop, and the sign-in fails as Stopped, not signed in', async () => {
    const stop = new AbortController()
    const claude = vi.fn(async (args: string[], options?: { stop?: AbortSignal; detached?: boolean }) => {
      if (args[1] === 'login') return ok('Login successful.')
      if (!stop.signal.aborted) {
        expect(options).toEqual({ stop: stop.signal })
        // Stop pressed while the status read ran; the read answered all the same.
        stop.abort()
      }
      return ok('{"loggedIn":true}')
    })
    const auth = createClaudeAuth(claude)
    expect(await auth.signIn(stop.signal)).toEqual({ ok: false, output: 'Login successful.\nStopped' })
    // The stopped read is not kept: the next status reads again.
    expect(await auth.status()).toBe('signed-in')
    expect(claude).toHaveBeenCalledTimes(3)
  })

  it("each status read runs in the app's runs under a key of its own, so the quit's stopAll kills it", async () => {
    const runs = stoppableByKey<string>()
    const signals: AbortSignal[] = []
    const claude = vi.fn(
      (_args: string[], options?: { stop?: AbortSignal }) =>
        new Promise<Ran>((resolve) => {
          signals.push(options!.stop!)
          options!.stop!.addEventListener('abort', () => resolve({ code: null, output: '' }))
        }),
    )
    const auth = createClaudeAuth(claude, runs)
    // A sign-in under way is neither joined nor stopped by a status read, nor the read by its Stop.
    const signIn = runs.run('signIn:claude', (stop) => new Promise<string>((resolve) => stop.addEventListener('abort', () => resolve('stopped'))))
    const status = auth.status()
    await new Promise((r) => setTimeout(r, 0))
    expect(claude).toHaveBeenCalledWith(['auth', 'status', '--json'], { stop: signals[0] })
    expect(runs.stop('signIn:claude')).toBe(true)
    expect(await signIn).toBe('stopped')
    expect(signals[0]!.aborted).toBe(false)
    await runs.stopAll()
    expect(signals[0]!.aborted).toBe(true)
    expect(await status).toBe('unknown')
  })

  it('a stopped sign-in hands claude its Stop, in its own process group, and fails with its output and Stopped', async () => {
    const stop = new AbortController()
    const claude = vi.fn(async (args: string[], options?: { stop?: AbortSignal; detached?: boolean }) => {
      if (args[1] !== 'login') return ok('{"loggedIn":false}')
      expect(options).toEqual({ stop: stop.signal, detached: true })
      stop.abort()
      return { code: null, output: 'Opening browser to sign in...' }
    })
    const auth = createClaudeAuth(claude)
    expect(await auth.signIn(stop.signal)).toEqual({ ok: false, output: 'Opening browser to sign in...\nStopped' })
    // The status is read afresh next time, not kept from before the sign-in.
    expect(await auth.status()).toBe('signed-out')
    expect(claude).toHaveBeenCalledTimes(2)
  })
})

describe('readToEnd', () => {
  const child = () => {
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const c = Object.assign(new EventEmitter(), { stdout, stderr, kill: () => true }) as unknown as ShellChild & EventEmitter
    return { c, stdout, stderr }
  }

  it('keeps both streams as they came, without escape sequences, and the exit code', async () => {
    const { c, stdout, stderr } = child()
    const done = readToEnd(c)
    stdout.write('Downloading \x1b[32mclaude\x1b[0m\n')
    await new Promise((r) => setImmediate(r))
    stderr.write('warning: slow\n')
    await new Promise((r) => setImmediate(r))
    stdout.write('done\n')
    await new Promise((r) => setImmediate(r))
    c.emit('close', 0, null)
    expect(await done).toEqual({ code: 0, output: 'Downloading claude\nwarning: slow\ndone\n' })
  })

  it('rejects when the process could not start', async () => {
    const { c } = child()
    const done = readToEnd(c)
    c.emit('error', new Error('spawn curl ENOENT'))
    await expect(done).rejects.toThrow('spawn curl ENOENT')
  })

  it('Stop kills the process and answers at once with the output so far, code null, ignoring what comes after', async () => {
    const { c, stdout } = child()
    const kill = vi.fn(() => true)
    c.kill = kill
    const stop = new AbortController()
    const done = readToEnd(c, stop.signal)
    stdout.write('downloading\n')
    await new Promise((r) => setImmediate(r))
    stop.abort()
    expect(await done).toEqual({ code: null, output: 'downloading\n' })
    // No pid (a fake), so the process itself, not a group.
    expect(kill).toHaveBeenCalledWith('SIGKILL')
    stdout.write('late\n')
    c.emit('close', 0, null)
  })

  it('a Stop that already aborted kills the process as the read starts', async () => {
    const { c } = child()
    const kill = vi.fn(() => true)
    c.kill = kill
    expect(await readToEnd(c, AbortSignal.abort())).toEqual({ code: null, output: '' })
    expect(kill).toHaveBeenCalledWith('SIGKILL')
  })
})

describe('real installs under test', () => {
  it('refuses the real installer and every claude run that changes something, so no test can touch the machine', async () => {
    expect(() => appInstallDeps(async () => ({ claude: 'installed', codex: 'missing', gemini: 'missing', copilot: 'missing' }), async () => {})).toThrow(/real installs are off in tests/)
    await expect(appRunCli('gemini', ['update'])).rejects.toThrow(/gemini update refused: real installs are off in tests/)
    await expect(appRunCli('claude', ['update'])).rejects.toThrow(/claude update refused: real installs are off in tests/)
    await expect(runClaude(['plugin', 'install', 'placeholder@market'])).rejects.toThrow(/real installs are off in tests/)
    await expect(runClaude(['auth', 'login'])).rejects.toThrow(/real installs are off in tests/)
  })
})

it('installs Copilot through Homebrew and detects it without starting sign-in', async () => {
  const { deps, calls } = fakeDeps({}, { ...missing, copilot: 'installed' })
  expect((await installAgent('copilot', deps)).ok).toBe(true)
  expect(calls).toEqual(['shell brew install --cask copilot-cli', 'reread', 'detect'])
})
