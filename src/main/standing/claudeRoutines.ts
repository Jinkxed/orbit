import { spawn } from 'node:child_process'
import { isRecord } from '../../shared/guards'
import { scratchFolder, stopper } from '../housekeeping/types'
import { parseJsonObject } from '../jsonl'
import { claudeChildEnv, installedClaudeBin } from '../providers/claude/binary'
import { JsonRpcClient } from '../providers/jsonrpc'
import { addRoutineResult, noRoutineFinds, type RoutineFinds } from '../tickets/routines'
import { waitAtMost } from '../timeout'
import { OUTPUT_DRAIN_MS, STOP_WAIT_MS } from '../usage/fetch'

/** MCP returns RemoteTrigger's raw {status, json}, where a transcript shows HTTP <status> and that same JSON.
 * Only a complete list can reconcile deletions. Claude exposes cursors for run history, not the routine list. */
export function routineList(result: unknown, at: number): RoutineFinds {
  const content = isRecord(result) && !result.isError && Array.isArray(result.content) ? result.content : []
  const part = content.length === 1 ? content[0] : null
  const response = isRecord(part) && part.type === 'text' ? parseJsonObject<unknown>(part.text) : null
  if (!isRecord(response) || response.status !== 200 || typeof response.json !== 'string') {
    throw new Error('Claude Code could not list routines. Check your sign-in and Claude Code version.')
  }
  const finds = noRoutineFinds()
  addRoutineResult({ action: 'list', firstPage: true, routineId: null }, ['HTTP 200\n', response.json], at, finds)
  if (!finds.lists.length) throw new Error('Claude Code returned an incomplete routine list.')
  return finds
}

/** One fixed read through Claude Code's own MCP server. No model, project settings, transcript or borrowed login. */
export async function fetchClaudeRoutines(signal: AbortSignal, now = Date.now) {
  const env = claudeChildEnv()
  const bin = await installedClaudeBin(env)
  signal.throwIfAborted()
  if (!bin) return null
  const folder = scratchFolder()
  try {
    const child = spawn(bin, ['--setting-sources', '', '--strict-mcp-config', 'mcp', 'serve'], {
      cwd: folder.path, env, stdio: ['pipe', 'pipe', 'ignore'],
    })
    const rpc = new JsonRpcClient(child.stdout, child.stdin, 'Claude Code')
    const exited = new Promise<void>((resolve) => {
      child.once('error', (err) => {
        rpc.close(err)
        resolve()
      })
      child.once('exit', () => {
        resolve()
        // A wrapper can exit while another process still holds stdout. Drain a final reply, then fail the request.
        if (rpc.inFlight) setTimeout(() => rpc.close(new Error('Claude Code exited before answering.')), OUTPUT_DRAIN_MS).unref()
      })
    })
    const stop = stopper(child, exited)
    try {
      await rpc.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'orbit', version: '1' } }, signal)
      rpc.notify('notifications/initialized')
      const result = await rpc.request('tools/call', { name: 'RemoteTrigger', arguments: { action: 'list' } }, signal)
      return { result, at: now() }
    } finally {
      stop()
      await waitAtMost(exited, STOP_WAIT_MS)
      child.stdout.destroy()
      child.stdin.destroy()
    }
  } finally {
    folder.remove()
  }
}
