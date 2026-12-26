import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { access, mkdtemp, rename, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AgentActionResult, AgentAuth, DetectedAgents, UpdatableProvider } from '../../shared/agents'
import { errorMessage } from '../../shared/errors'
import { PROVIDER_NAME } from '../../shared/providerNames'
import type { CliProvider } from '../../shared/types'
import { parseJsonObject } from '../jsonl'
import { ps } from '../outside/liveness'
import { claudeChildEnv, resolveClaudeBin } from '../providers/claude/binary'
import { resolveGeminiBin } from '../providers/gemini/binary'
import type { StoppableByKey } from '../serial'
import { addToPath, readToEnd, rereadTerminalEnv, type Ran, spawnLoginShell } from '../shell'

/** The installers Claude Code and Antigravity publish, run in the login shell. Each lands its CLI in ~/.local/bin. */
export const INSTALL_COMMAND: Record<Exclude<CliProvider, 'codex'>, string> = {
  claude: 'curl -fsSL https://claude.ai/install.sh | bash',
  copilot: 'brew install --cask copilot-cli',
  gemini: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
}

/**
 * The ChatGPT app's disk image, as OpenAI's Codex page links it: Orbit runs the Codex CLI bundled in the app
 * (codex/binary.ts), so installing Codex installs the app. Not the older sidekick build, which has no bundled CLI.
 */
export const CHATGPT_DMG_URL = 'https://persistent.oaistatic.com/codex-app-prod/ChatGPT.dmg'

/** Where the ChatGPT app is copied to; the bundled Codex CLI's path (BUNDLED_CODEX_BIN) is inside it. */
export const CHATGPT_APP = '/Applications/ChatGPT.app'

/** The most of an install's output a result carries: its end, where an installer says what went wrong. */
const OUTPUT_TAIL = 4000

/** What installing needs, apart so tests run it with fakes. */
export interface InstallDeps {
  /** Runs a command in the login shell, in the home folder, to its end; `stop` ends it (readToEnd). */
  shell(command: string, stop?: AbortSignal): Promise<Ran>
  /** Runs a program (curl, hdiutil, ditto) to its end, in its own process group; `stop` ends it (readToEnd). */
  exec(file: string, args: string[], stop?: AbortSignal): Promise<Ran>
  /** A new empty folder of Orbit's own, for the disk image and its mount. */
  tempDir(): Promise<string>
  remove(path: string): Promise<void>
  /** Whether the ChatGPT app is running now (chatGptRunning); rejects when that cannot be told. */
  chatGptRunning(): Promise<boolean>
  exists(path: string): Promise<boolean>
  /** Moves a file or folder within its volume (rename(2)). */
  rename(from: string, to: string): Promise<void>
  /**
   * Moves a file or folder to the Trash through the system's Trash API (Electron's shell.trashItem), which needs no
   * Full Disk Access, as ~/.Trash itself would.
   */
  trash(path: string): Promise<void>
  /** A new random name part, for the staging copy beside /Applications/ChatGPT.app. */
  unique(): string
  /** Reads the terminal's environment again and adopts it. */
  rereadEnv(): Promise<void>
  /** Detects the agents again (fresh). */
  detect(): Promise<DetectedAgents>
  /** The environment whose PATH gains ~/.local/bin; process.env in the app. */
  env: NodeJS.ProcessEnv
  home: string
}

/** The end of `text`, at most OUTPUT_TAIL characters. */
const tail = (text: string): string => (text.length > OUTPUT_TAIL ? text.slice(-OUTPUT_TAIL) : text).trim()

/** What a stopped install, sign-in or plugin run ends with, after the output it printed. */
export const STOPPED = 'Stopped'

/** The ChatGPT app's own executable, as `ps -o comm` names it: ChatGPT.app wherever it is installed. */
const CHATGPT_EXE = /\/ChatGPT\.app\/Contents\/MacOS\/ChatGPT$/

/**
 * Whether the ChatGPT app is running: a process whose executable is ChatGPT.app's own (`read` is ps, Apple's, one
 * start). Its helpers and the Codex CLI bundled in it are not the app.
 */
export async function chatGptRunning(read: (args: string[]) => Promise<string | null> = ps): Promise<boolean> {
  const out = await read(['-axo', 'comm='])
  if (out === null) throw new Error('Could not tell whether ChatGPT is running.')
  return out.split('\n').some((line) => CHATGPT_EXE.test(line.trim()))
}

/**
 * What OpenAI's ChatGPT app must satisfy, as one codesign designated requirement: a certificate chain Apple issued, its
 * bundle id, and OpenAI's Developer ID team in the signing certificate. `--verify` alone accepts any valid signature.
 */
const CHATGPT_REQUIREMENT = 'anchor apple generic and identifier "com.openai.codex" and certificate leaf[subject.OU] = "2DC432GLL2"'

/**
 * Installs the ChatGPT app, refused while ChatGPT runs: downloads its disk image, attaches it read-only (no Finder
 * window), copies the app to a staging folder beside /Applications/ChatGPT.app and checks the copy is OpenAI's ChatGPT
 * app with a valid signature, then moves an app already there to the Trash (never deleted) and the copy into its place,
 * so nothing of an older app is merged into the new one. Any failure removes the staging copy; one before the old app
 * went to the Trash leaves it where it was, one after says it is in the Trash. Always detaches the image and deletes the
 * download. Answers as the first step that failed, or the last, with every step's output; `stop` ends the step running.
 */
async function installChatGpt(deps: InstallDeps, stop?: AbortSignal): Promise<Ran> {
  const output: string[] = []
  // A stopped step says nothing of its own: installAgent ends the output with STOPPED.
  const failed = (code: number | null, why: string): Ran => ({ code, output: [...output, ...(stop?.aborted ? [] : [why])].join('\n') })
  const step = async (file: string, args: string[]): Promise<Ran> => {
    const ran = await deps.exec(file, args, stop)
    if (ran.output.trim()) output.push(ran.output.trim())
    return ran
  }
  /** Null while ChatGPT is not running, else the install's refusal. */
  const refusedWhileRunning = async (): Promise<Ran | null> => {
    const running = await deps.chatGptRunning().catch((err: unknown) => errorMessage(err))
    if (running === false) return null
    return failed(1, running === true ? 'Quit ChatGPT to install it.' : running)
  }
  const refused = await refusedWhileRunning()
  if (refused) return refused
  const download = await deps.tempDir()
  let mount: string | null = null
  // From the attach on: a stopped attach may have mounted the image all the same, so it is detached too.
  let attached = false
  let staging: string | null = null
  let placed = false
  try {
    const dmg = join(download, 'ChatGPT.dmg')
    let ran = await step('/usr/bin/curl', ['-fsSL', '-o', dmg, CHATGPT_DMG_URL])
    if (ran.code !== 0) return failed(ran.code, 'Could not download the ChatGPT app.')
    mount = await deps.tempDir()
    ran = await step('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mount, dmg])
    attached = ran.code === 0 || stop?.aborted === true
    if (ran.code !== 0) return failed(ran.code, 'Could not open the ChatGPT disk image.')
    const apps = dirname(CHATGPT_APP)
    staging = join(apps, `.ChatGPT.app.orbit-${deps.unique()}`)
    ran = await step('/usr/bin/ditto', [join(mount, 'ChatGPT.app'), staging])
    if (ran.code !== 0) return failed(ran.code, `Could not copy ChatGPT.app to ${apps}.`)
    // The copy goes in only as OpenAI's app, its signature intact: codesign's output is kept only when it fails.
    ran = await deps.exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', `-R=${CHATGPT_REQUIREMENT}`, staging], stop)
    if (ran.code !== 0) {
      if (ran.output.trim()) output.push(ran.output.trim())
      return failed(ran.code, "The downloaded app is not OpenAI's validly signed ChatGPT app, so it was not installed.")
    }
    // ChatGPT may have been opened during the download.
    const refusedNow = stop?.aborted ? failed(null, '') : await refusedWhileRunning()
    if (refusedNow) return refusedNow
    const replacing = await deps.exists(CHATGPT_APP)
    if (replacing) {
      try {
        await deps.trash(CHATGPT_APP)
      } catch (err) {
        return failed(1, `Could not move the ChatGPT app already in ${apps} to the Trash: ${errorMessage(err)}`)
      }
    }
    try {
      await deps.rename(staging, CHATGPT_APP)
      placed = true
    } catch (err) {
      // The Trash gives no path back, so the old app cannot be put back from it here.
      const why = `Could not move the new ChatGPT.app into ${apps}: ${errorMessage(err)}`
      return failed(1, replacing ? `${why}\nThe old ChatGPT app is in the Trash.` : why)
    }
    return { code: 0, output: output.join('\n') }
  } finally {
    if (staging && !placed) await deps.remove(staging).catch(() => {})
    if (attached && mount) {
      const detached = await deps.exec('/usr/bin/hdiutil', ['detach', mount]).catch(() => null)
      if (detached?.code !== 0) await deps.exec('/usr/bin/hdiutil', ['detach', '-force', mount]).catch(() => null)
    }
    if (mount) await deps.remove(mount).catch(() => {})
    await deps.remove(download).catch(() => {})
  }
}

/**
 * Installs an agent CLI from Orbit: Claude Code and Antigravity by their published installers in the login shell, Codex
 * by installing the ChatGPT app. Then, whatever the install did, Orbit reads the terminal's environment again, puts
 * ~/.local/bin on its own PATH when missing (the Claude installer edits no shell profile), and detects again. Works
 * only when the installer succeeded and detection then finds the agent; otherwise fails with the end of the output.
 * `stop` is its Stop: the step running is killed, and the install fails with the output so far and STOPPED.
 */
export async function installAgent(provider: CliProvider, deps: InstallDeps, stop?: AbortSignal): Promise<AgentActionResult> {
  let ran: Ran
  try {
    ran = provider === 'codex' ? await installChatGpt(deps, stop) : await deps.shell(INSTALL_COMMAND[provider], stop)
  } catch (err) {
    ran = { code: null, output: `Could not start the install: ${errorMessage(err)}` }
  }
  await deps.rereadEnv().catch(() => {})
  addToPath(deps.env, join(deps.home, '.local', 'bin'))
  const found = await deps.detect().catch(() => null)
  const failed = runFailed(ran, 'install', stop)
  if (failed) return failed
  if (found?.[provider] !== 'installed') return { ok: false, output: tail(`${ran.output}\nThe install finished, but Orbit still cannot find ${PROVIDER_NAME[provider]}.`) }
  return { ok: true, output: tail(ran.output) }
}

/**
 * How an install's or update's run failed, after the output it printed: Stopped once `stop` aborted, else stopped or its
 * exit code when it did not exit 0. Null when it exited 0.
 */
function runFailed(ran: Ran, what: 'install' | 'update', stop?: AbortSignal): AgentActionResult | null {
  if (stop?.aborted) return { ok: false, output: tail(`${ran.output}\n${STOPPED}`) }
  if (ran.code === 0) return null
  const ended = ran.code === null ? `The ${what} was stopped.` : `The ${what} failed (exit ${ran.code}).`
  return { ok: false, output: tail(`${ran.output}\n${ended}`) }
}

/**
 * Runs `provider`'s CLI, the one Orbit runs, with `args` to its end in its own process group; `stop` ends it
 * (readToEnd). Rejects when there is no such CLI or it cannot start. Apart so tests pass a fake.
 */
export type RunCli = (provider: UpdatableProvider, args: string[], stop?: AbortSignal) => Promise<Ran>

/**
 * Updates an installed agent CLI by its own `update` command (Settings > Providers' Update): Claude Code's and
 * Antigravity's each check for a newer release and install it, or say the CLI is current. Works when it exits 0, with
 * the end of what it printed; otherwise fails with that and how it ended. `stop` is its Stop, as for an install.
 */
export async function updateAgent(provider: UpdatableProvider, run: RunCli, stop?: AbortSignal): Promise<AgentActionResult> {
  let ran: Ran
  try {
    ran = await run(provider, ['update'], stop)
  } catch (err) {
    return { ok: false, output: `Could not start the update: ${errorMessage(err)}` }
  }
  return runFailed(ran, 'update', stop) ?? { ok: true, output: tail(ran.output) }
}

/**
 * Set by the test setup (tests/setup.ts): real installs, sign-ins and plugin changes refuse, so a test that forgets to
 * inject a fake can never install or change anything on the machine running it.
 */
export const NO_REAL_INSTALLS_ENV = 'ORBIT_TEST_NO_REAL_INSTALLS'

function refuseUnderTest(what: string): void {
  if (process.env[NO_REAL_INSTALLS_ENV]) throw new Error(`${what} refused: real installs are off in tests (${NO_REAL_INSTALLS_ENV})`)
}

/**
 * Installing as the app does it: the login shell, the system's curl, hdiutil, ditto and codesign, Orbit's own PATH, and
 * `trash` (Electron's shell.trashItem, passed in so this module does not load Electron).
 */
export function appInstallDeps(detect: () => Promise<DetectedAgents>, trash: (path: string) => Promise<void>): InstallDeps {
  refuseUnderTest('Install')
  const home = homedir()
  return {
    shell: async (command, stop) => readToEnd(await spawnLoginShell(command, home), stop),
    // In its own process group, so Stop ends it and whatever it started.
    exec: (file, args, stop) => readToEnd(spawn(file, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] }), stop),
    tempDir: () => mkdtemp(join(tmpdir(), 'orbit-install-')),
    remove: (path) => rm(path, { recursive: true, force: true }),
    chatGptRunning,
    exists: (path) =>
      access(path).then(
        () => true,
        () => false,
      ),
    rename,
    trash,
    unique: () => randomBytes(6).toString('hex'),
    rereadEnv: () => rereadTerminalEnv(),
    detect,
    env: process.env,
    home,
  }
}

/** Running a CLI as the app does it: claude through runClaude, agy as found on Orbit's PATH, each in its own group. */
export const appRunCli: RunCli = async (provider, args, stop) => {
  refuseUnderTest(`${provider} ${args.join(' ')}`)
  if (provider === 'claude') return runClaude(args, { stop, detached: true })
  const bin = await resolveGeminiBin()
  // Stopped before it started (as runClaude does): nothing starts.
  if (stop?.aborted) return { code: null, output: '' }
  return readToEnd(spawn(bin, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] }), stop)
}

type AuthStatusJson = { loggedIn?: unknown }

/**
 * Reads `claude auth status --json`'s answer: `loggedIn` true or false; anything else says nothing. When the whole is
 * not JSON, the object is read from its first `{` to its last `}`, so a warning printed around it does not hide it.
 */
export function parseClaudeAuth(output: string): AgentAuth {
  const status =
    parseJsonObject<AuthStatusJson>(output) ?? parseJsonObject<AuthStatusJson>(output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1))
  return status?.loggedIn === true ? 'signed-in' : status?.loggedIn === false ? 'signed-out' : 'unknown'
}

/** How runClaude runs claude. */
export interface ClaudeRunOptions {
  /**
   * Its Stop: once it aborts, claude's process group is killed and the run answers at once, code null, with the output
   * so far (readToEnd); when it has already aborted, nothing starts and the run answers that way with no output.
   */
  stop?: AbortSignal
  /** In its own process group; the default whenever there is a `stop`, so Stop ends whatever claude started. */
  detached?: boolean
}

/**
 * Runs the installed claude with `args` to its end, with its own environment (claudeChildEnv). Rejects when there is
 * no claude, or it cannot start.
 */
export async function runClaude(args: string[], { stop, detached = stop !== undefined }: ClaudeRunOptions = {}): Promise<Ran> {
  if (stop?.aborted) return { code: null, output: '' }
  // Only the read-only status check may run for real under test.
  if (!(args[0] === 'auth' && args[1] === 'status')) refuseUnderTest(`claude ${args.slice(0, 2).join(' ')}`)
  const bin = await resolveClaudeBin()
  return readToEnd(spawn(bin, args, { env: claudeChildEnv(process.env), detached, stdio: ['ignore', 'pipe', 'pipe'] }), stop)
}

/**
 * Claude Code's sign-in, the only one Orbit shows (Codex signs in through the ChatGPT app, Antigravity on its first run).
 */
export interface ClaudeAuth {
  /**
   * Whether Claude Code says it is signed in (`claude auth status --json`): read once and kept, since each read starts a
   * process that can take seconds here, with calls meanwhile sharing that read, until a sign-in or forget(). A claude
   * that cannot say (not installed, unreadable output) is unknown.
   */
  status(): Promise<AgentAuth>
  /**
   * Signs Claude Code in: `claude auth login`, which opens the browser, run in its own process group and answered when
   * it exits. Works when it exits 0 and the status, read again, then says signed in. `stop` is its Stop, for the login
   * and that read alike: the one running is killed, and the sign-in fails with its output and STOPPED.
   */
  signIn(stop?: AbortSignal): Promise<AgentActionResult>
  /** Drops the kept status, so the next status() reads it again: a fresh detection may find claude installed or gone. */
  forget(): void
}

/**
 * Claude Code's sign-in, run by `claude` (runClaude in the app; a fake in tests). With `runs` (the app's agent runs),
 * each status read runs there under a key of its own, so the quit's stopAll kills it; the read after a sign-in runs
 * under the sign-in's own Stop.
 */
export function createClaudeAuth(
  claude: (args: string[], options?: ClaudeRunOptions) => Promise<Ran> = runClaude,
  runs?: StoppableByKey<string>,
): ClaudeAuth {
  let kept: Promise<AgentAuth> | null = null
  let reads = 0
  const read = (stop?: AbortSignal): Promise<AgentAuth> =>
    claude(['auth', 'status', '--json'], ...(stop ? [{ stop }] : [])).then(
      (ran) => parseClaudeAuth(ran.output),
      () => 'unknown' as const,
    )
  return {
    status: () => (kept ??= runs ? runs.run(`claudeAuthStatus:${++reads}`, read) : read()),
    forget: () => {
      kept = null
    },
    async signIn(stop) {
      kept = null
      let ran: Ran
      try {
        ran = await claude(['auth', 'login'], stop ? { stop, detached: true } : { detached: true })
      } catch (err) {
        return { ok: false, output: `Could not start the sign-in: ${errorMessage(err)}` }
      }
      if (stop?.aborted) return { ok: false, output: tail(`${ran.output}\n${STOPPED}`) }
      if (ran.code !== 0) return { ok: false, output: tail(`${ran.output}\nThe sign-in failed (exit ${ran.code ?? 'stopped'}).`) }
      const status = read(stop)
      kept = status
      const signedIn = (await status) === 'signed-in'
      if (stop?.aborted) {
        // A read cut short says nothing: the next status reads again.
        if (kept === status) kept = null
        return { ok: false, output: tail(`${ran.output}\n${STOPPED}`) }
      }
      if (!signedIn) return { ok: false, output: tail(`${ran.output}\nClaude Code is still not signed in.`) }
      return { ok: true, output: tail(ran.output) }
    },
  }
}
