import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { macOSBlocks } from '../../../src/main/folderGrant'
import { boardRows } from '../../../src/main/outside/file'
import type { ClaudeAdapter } from '../../../src/main/providers/claude/adapter'
import { FakeAdapter } from '../../../src/main/providers/fake'
import { replyToSession } from '../../../src/main/sessions'
import { openDb } from '../../../src/main/store/db'
import { listEventsForRun, listOpenPendingForRun } from '../../../src/main/store/runs'
import { RunSupervisor } from '../../../src/main/supervisor'
import { msg } from '../helpers'

// Only the separate live test can inject an adapter. Neither GUI can start it.
export const marker = 'touch orbit-mobile.txt'
export const instruction = 'Use the Bash tool to run exactly this single command and nothing else: ' + marker

export async function pilot(live?: ClaudeAdapter) {
  const root = mkdtempSync(live ? '/tmp/om-' : join(tmpdir(), 'orbit-mobile-'))
  const previous = process.env.ORBIT_HOME
  process.env.ORBIT_HOME = root
  const db = openDb(join(root, 'pilot.db'))
  function dispose() {
    db.close()
    if (previous === undefined) delete process.env.ORBIT_HOME
    else process.env.ORBIT_HOME = previous
    rmSync(root, { recursive: true, force: true })
  }
  const agent = new FakeAdapter('claude')
  const codex = new FakeAdapter('codex')
  const gemini = new FakeAdapter('gemini')
  const supervisor = new RunSupervisor(db, {
    claude: live ?? agent, codex, gemini, copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot'),
  }, () => {})
  const deps = { db, supervisor, sources: [], home: root, folderChecks: macOSBlocks() }
  const run = await supervisor.startRun('claude', msg(live ? 'Reply only READY. Do not use tools.' : 'Check the checkout totals'),
    { folder: root, ...(live ? { model: 'claude-haiku-5-5' } : {}) }).catch(error => { dispose(); throw error })
  const ref = { type: 'run' as const, id: run.id }
  if (!live) {
    agent.emit(run.id, { type: 'message', role: 'assistant', text: 'Two checks failed. Should I rerun them?', final: true })
    agent.emit(run.id, { type: 'turn.completed' })
  }

  let owner: string | undefined
  let invitation: { token: string; until: number } | undefined
  let candidate: string | undefined
  let generation: string | undefined
  const command = live ? marker : 'npm test'
  if (live) live.onEvent((id, event) => {
    if (id === run.id && event.type === 'request.opened') generation = randomUUID()
  })
  function currentApproval() {
    const requests = listOpenPendingForRun(db, run.id)
    const pending = requests[0]
    if (!pending || requests.length !== 1 || pending.kind !== 'approval') return
    const prompt = pending.prompt as { tool_name?: string; input?: { command?: string } } | null
    if (prompt?.tool_name === 'Bash' && prompt.input?.command === command) return pending
  }
  const receipts = new Map<string, { input: string; status: string }>()

  function invite(now = Date.now()) {
    candidate = undefined
    invitation = { token: randomUUID(), until: now + 120_000 }
    return invitation.token
  }
  function confirm(peer: string) {
    if (!invitation || Date.now() >= invitation.until || peer !== candidate || owner) return false
    owner = peer
    invitation = candidate = undefined
    return true
  }
  function revoke() {
    owner = invitation = candidate = undefined
    receipts.clear()
  }
  function ask() {
    generation = randomUUID()
    agent.emit(run.id, { type: 'request.opened', providerRequestId: 'tool', kind: 'approval', prompt: { tool_name: 'Bash', input: { command } } })
  }
  function snapshot() {
    const [row] = boardRows(db, [], { home: root, only: 'runs' })
    // Keep four turns, including the one awaiting a decision. Both demo
    // views place the first message on the user's side.
    const history = listEventsForRun(db, run.id, { type: 'message' }).flatMap(e => e.type === 'message' ? [e.text] : [])
    const messages = history.slice(history.length % 2 ? -7 : -8)
    const pending = currentApproval()
    return { status: 'ok', session: run.id, title: row!.title, messages, ...(pending ? { command, generation } : {}) }
  }

  // The gateway serializes requests. Only the authenticated WireGuard peer identifies
  // the caller. This closed fixture has one session, one possible tool and one phone.
  async function handle(peer: string, raw: unknown) {
    if (!raw || typeof raw !== 'object' || !peer) return { status: 'invalid' }
    const { action, session, text, id, generation: seen } = raw as Record<string, unknown>
    if (action === 'pair') {
      if (owner || candidate || !invitation || invitation.token !== text || Date.now() >= invitation.until) return { status: 'denied' }
      candidate = peer
      return { status: 'confirm' }
    }
    if (owner !== peer) return { status: 'denied' }
    if (action === 'read') return snapshot()
    if (session !== run.id || typeof id !== 'string' || !id || id.length > 80) return { status: 'invalid' }
    const input = JSON.stringify([action, session, text, seen])
    const prior = receipts.get(id)
    if (prior) return { status: prior.input === input ? prior.status : 'conflict' }
    const receipt = { input, status: 'unknown' }
    if (action === 'reply') {
      if (live && (text !== instruction || receipts.size)) return { status: 'invalid' }
      if (typeof text !== 'string' || !text.trim() || text.length > 1000 || /^[!/]/.test(text.trimStart())) return { status: 'invalid' }
      if (listOpenPendingForRun(db, run.id).length) return { status: 'busy' }
      receipts.set(id, receipt)
      await replyToSession(deps, ref, msg(text))
      receipt.status = 'accepted'
      if (!live) ask()
    } else if (action === 'allow' || action === 'deny') {
      const pending = currentApproval()
      if (!pending || !generation || seen !== generation) return { status: 'stale' }
      receipts.set(id, receipt)
      const answer = await supervisor.answer(pending.id, { kind: 'approval', decision: action === 'allow' ? 'accept' : 'decline' })
      receipt.status = answer.ok ? 'answered' : 'stale'
      if (answer.ok && !live) {
        agent.emit(run.id, { type: 'message', role: 'assistant', text: action === 'allow' ? 'Simulated rerun complete.' : 'Rerun cancelled.', final: true })
        agent.emit(run.id, { type: 'turn.completed' })
      }
    } else return { status: 'invalid' }
    return { status: receipt.status }
  }
  return {
    invite, confirm, revoke, handle, agent, codex, gemini, snapshot, root, deps, runId: run.id,
    async answerOnMac() {
      const pending = listOpenPendingForRun(db, run.id)[0]!
      await supervisor.answer(pending.id, { kind: 'approval', decision: 'decline' })
      ask() // Same underlying request key, fresh presentation.
    },
    dispose,
  }
}
