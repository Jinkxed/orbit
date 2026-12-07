import { spawn } from 'node:child_process'
import { isRecord } from '../../shared/guards'
import type { ModelInfo } from '../../shared/models'
import { removeScratchProject } from '../housekeeping/claude'
import { scratchFolder, stopper } from '../housekeeping/types'
import { claudeChildEnv } from '../providers/claude/binary'
import { controlRequest, readMessages, writeMessage } from '../providers/claude/stream'
import type { CodexAdapter } from '../providers/codex/adapter'
import { type ChildLike, collectStderr, withStderr } from '../providers/common'
import { waitAtMost } from '../timeout'
import { agyBin, type BinLookup, claudeBin, OUTPUT_DRAIN_MS, type Runner, runCli, runInScratch, STOP_WAIT_MS } from '../usage/fetch'
import { parseAgyModels, parseClaudeModels, parseCodexModels } from './parse'

/**
 * A `claude` that runs no turn and is only asked to initialize: stream-json both ways, nothing persisted, no settings
 * file loaded (no hooks, no project config; `--setting-sources` takes the empty string as its own argv entry), and no
 * MCP server started (`--strict-mcp-config` with none given).
 */
export const CLAUDE_MODELS_ARGS = [
  '-p',
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--verbose',
  '--no-session-persistence',
  '--setting-sources',
  '',
  '--strict-mcp-config',
]

/** The Antigravity CLI's model list: one line per model and thinking level. */
export const AGY_MODELS_ARGS = ['models']

/** The id Orbit's initialize request goes out with. */
const MODELS_REQUEST = 'orbit-models'

/** Starts the `claude` child; tests pass a stand-in. */
export type SpawnClaude = (bin: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => ChildLike

const spawnClaude: SpawnClaude = (bin, args, { cwd, env }) => spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })

/**
 * Sends initialize to a started `claude` and resolves with its answer's `models`. No clock runs: it waits on the process
 * (a start can queue many seconds behind the Mac's endpoint-security agent). Rejects with the CLI's error when it
 * refuses, with stderr's last lines as soon as it exits first, or when `signal` aborts. Either way the child is then
 * stopped (SIGTERM, then SIGKILL; stopper, which signals no child that already exited) and the call settles once it
 * exited, at most STOP_WAIT_MS later, so the scratch folder's removal never races it.
 */
async function askModels(child: ChildLike, signal?: AbortSignal): Promise<unknown> {
  child.stdin.on('error', () => {})
  // Exit, not close: a grandchild holding the pipes open would hold close back after the CLI itself is gone.
  const exited = new Promise<void>((resolve) => {
    child.on('exit', () => resolve())
    child.on('error', () => resolve())
  })
  const closed = new Promise<void>((resolve) => child.on('close', () => resolve()))
  const stop = stopper(child, exited)
  const stderr = collectStderr(child.stderr)
  let onStop = () => {}
  const answer = new Promise<unknown>((resolve, reject) => {
    // Any JSON may come on a line: one that is no control_response to this request, with a response object, is not
    // the answer.
    readMessages(child.stdout, (m: unknown) => {
      if (!isRecord(m) || m['type'] !== 'control_response') return
      const response = m['response']
      if (!isRecord(response) || response['request_id'] !== MODELS_REQUEST) return
      if (response['subtype'] === 'error') {
        const why = typeof response['error'] === 'string' && response['error'] ? response['error'] : 'it refused'
        reject(new Error(`Claude Code could not list its models: ${why}`))
      } else resolve(isRecord(response['response']) ? response['response']['models'] : undefined)
    })
    child.on('error', (err: NodeJS.ErrnoException) =>
      reject(new Error(err.code === 'ENOENT' ? 'Claude Code is not installed or not on PATH.' : `Claude Code could not start: ${err.message}`)),
    )
    // What it printed before it exited (an answer, or why it failed) is read first.
    child.on('exit', (code, sig) => {
      const why = `Claude Code exited (${sig ? `signal ${sig}` : `code ${code}`}) before it listed its models`
      void waitAtMost(closed, OUTPUT_DRAIN_MS).then(() => reject(new Error(withStderr(why, stderr))))
    })
    onStop = () => reject(new Error('Claude Code was stopped before it answered.'))
    if (signal?.aborted) onStop()
    else signal?.addEventListener('abort', onStop, { once: true })
  })
  writeMessage(child.stdin, controlRequest(MODELS_REQUEST, { subtype: 'initialize' }))
  try {
    return await answer
  } finally {
    signal?.removeEventListener('abort', onStop)
    stop()
    await waitAtMost(exited, STOP_WAIT_MS)
  }
}

/**
 * The models Claude Code lists for the account, from the initialize answer of a `claude` started for nothing else in
 * a fresh scratch folder, as its own session (no ties Orbit inherited from a parent). The folder and the project folder
 * the CLI makes for it (removeScratchProject) go afterwards, whatever happens. A failed call looks the binary up again
 * next time. `signal` stops the child.
 */
export async function fetchClaudeModels(signal?: AbortSignal, spawnChild: SpawnClaude = spawnClaude, bin: BinLookup = claudeBin): Promise<ModelInfo[]> {
  let path: string
  try {
    path = await bin.get()
  } catch {
    throw new Error('Claude Code is not installed or not on PATH.')
  }
  if (signal?.aborted) throw new Error('Claude Code was stopped before it answered.')
  const folder = scratchFolder()
  try {
    return parseClaudeModels(await askModels(spawnChild(path, CLAUDE_MODELS_ARGS, { cwd: folder.path, env: claudeChildEnv() }), signal))
  } catch (err) {
    bin.reset()
    throw err
  } finally {
    folder.remove()
    await removeScratchProject(folder.path)
  }
}

/**
 * The models `agy models` lists for the account, run in a fresh scratch folder removed afterwards. A failed call
 * rejects with why (stderr's first line when it printed one) and looks the binary up again next time. No clock runs:
 * the call waits on the process until it exits or `signal` stops it.
 */
export async function fetchAgyModels(signal?: AbortSignal, run: Runner = runCli, bin: BinLookup = agyBin): Promise<ModelInfo[]> {
  const cli = { name: 'The Antigravity CLI (agy)', bin, args: AGY_MODELS_ARGS, env: process.env }
  return parseAgyModels(await runInScratch(cli, 'list its models', run, signal))
}

/**
 * The models Codex lists for the account, through Orbit's app-server connection (model/list). `signal` ends the call:
 * a request on that connection, dropped when it aborts, with no process or folder of its own to wait for.
 */
export async function fetchCodexModels(codex: Pick<CodexAdapter, 'listModels'>, signal?: AbortSignal): Promise<ModelInfo[]> {
  try {
    return parseCodexModels(await codex.listModels(signal))
  } catch (err) {
    throw signal?.aborted ? new Error('Codex was stopped before it answered.') : err
  }
}
