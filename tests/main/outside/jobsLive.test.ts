// @vitest-environment node
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { claudeSource } from '../../../src/main/outside/sources/claude'
import { SessionWatcher } from '../../../src/main/outside/watcher'
import { dbPath } from '../../../src/main/paths'
import { readClaudeHistory } from '../../../src/main/providers/claude/history'
import { subagentsDir } from '../../../src/main/providers/claude/jobs'
import { openDb } from '../../../src/main/store/db'
import { listExternalSessions } from '../../../src/main/store/external'

/**
 * The live path end to end, with real files and the real folder watch: a session's subagent writing a step moves the
 * stored job (and the board's change event) without the session's own transcript being written.
 */
const FIXTURE = join(__dirname, '../../fixtures/claude/background')
const SESSION = 'dddddddd-0000-4000-8000-000000000001'
const AGENT = 'a5f3c9e1d2b4a6087'

let root: string
let projects: string
let db: DatabaseSync
let watcher: SessionWatcher | null = null
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-jobs-live-'))
  process.env['ORBIT_HOME'] = join(root, 'orbit')
  mkdirSync(join(root, 'orbit'))
  projects = join(root, 'projects')
  cpSync(FIXTURE, join(projects, '-Users-someone-work-orbit'), { recursive: true })
  db = openDb(dbPath())
})
afterEach(() => {
  watcher?.dispose()
  watcher = null
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

/** Resolves once `check` holds, polling every 10 ms; rejects after `ms`. */
async function until(check: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe('background jobs follow their own records live', () => {
  it("a subagent's new step reaches the stored session within about a second, the session's transcript untouched", async () => {
    const env = { CLAUDE_PROJECTS_DIR: projects, CLAUDE_DESKTOP_SESSIONS_DIR: join(root, 'no-desktop'), CLAUDE_COWORK_SESSIONS_DIR: join(root, 'no-cowork') }
    let changes = 0
    watcher = new SessionWatcher(db, {
      sources: [claudeSource({ env, readHistory: (ref) => readClaudeHistory(ref, env), live: async () => null, log: () => {} })],
      housekeeper: () => null,
      onChange: () => changes++,
      log: () => {},
    })
    await watcher.scan()
    const stored = () => listExternalSessions(db).find((s) => s.nativeRef === SESSION)
    expect(stored()?.jobs.map((j) => j.name)).toEqual(['Run the integration suite', 'Build approval box'])
    expect(stored()!.jobs[1]!.activity?.tool?.name).toBe('Edit')
    watcher.watchFolders()
    // Let the watch settle before the write it must see.
    await new Promise((r) => setTimeout(r, 300))
    const before = changes
    const started = performance.now()
    appendFileSync(
      join(subagentsDir(join(projects, '-Users-someone-work-orbit', `${SESSION}.jsonl`)), `agent-${AGENT}.jsonl`),
      `${JSON.stringify({
        type: 'assistant',
        isSidechain: true,
        agentId: AGENT,
        message: { id: 'msg_live', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_live', name: 'Bash', input: { command: 'pnpm test' } }] },
      })}\n`,
    )
    await until(() => stored()!.jobs[1]!.activity?.tool?.name === 'Bash' && changes > before, 3_000)
    const latency = performance.now() - started
    console.log(`[jobs-live] subagent step to stored job and change event: ${Math.round(latency)} ms`)
    expect(latency).toBeLessThan(1_500)
  })
})
