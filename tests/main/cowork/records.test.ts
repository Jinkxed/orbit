// @vitest-environment node
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isCoworkSessionWrite } from '../../../src/main/cowork/paths'
import { isKnownCoworkSession, readCoworkRecords } from '../../../src/main/cowork/records'
import { claudeSource } from '../../../src/main/outside/sources/claude'
import { readClaudeHistory } from '../../../src/main/providers/claude/history'

const VM = 'placeholder-vm'
const REF = '3d000000-0000-4000-8000-000000000001'
const OTHER = '3d000000-0000-4000-8000-000000000002'
const CODE = '3d000000-0000-4000-8000-00000000000c'
/** Session uuids as the Claude app makes them now: each one's folder is named by its first 8 digits. */
const UUID_A = 'a1b2c3d4-0000-4000-8000-000000000001'
const UUID_B = 'b1b2c3d4-0000-4000-8000-000000000002'

let root: string
let org: string
let env: NodeJS.ProcessEnv

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-cowork-records-'))
  org = join(root, 'cowork', 'acct', 'org')
  mkdirSync(org, { recursive: true })
  mkdirSync(join(root, 'projects', '-placeholder-code'), { recursive: true })
  env = { CLAUDE_COWORK_SESSIONS_DIR: join(root, 'cowork'), CLAUDE_PROJECTS_DIR: join(root, 'projects'), CLAUDE_DESKTOP_SESSIONS_DIR: join(root, 'desktop') }
})
afterEach(() => {
  // A folder a test made unreadable is opened again, so it can be removed.
  for (const id of ['cw1', 'cw2']) {
    try {
      chmodSync(join(org, `local_${id}`, '.claude', 'projects'), 0o700)
    } catch {
      // never made
    }
  }
  rmSync(root, { recursive: true, force: true })
})

/** A Cowork record (`local_<id>.json`), written with its mtime at `at` (each rewrite moves it on). */
function record(id: string, cliSessionId: string, over: Record<string, unknown> = {}, at = Date.now()): void {
  const path = join(org, `local_${id}.json`)
  writeFileSync(path, JSON.stringify({ sessionId: `local_${id}`, cliSessionId, title: 'Placeholder title', vmProcessName: VM, ...over }))
  utimesSync(path, new Date(at), new Date(at))
}

/** Its transcript in the session's own folder; returns the folder that holds it. */
function transcript(id: string, cliSessionId: string): string {
  const dir = join(org, `local_${id}`, '.claude', 'projects', `-sessions-${VM}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, `${cliSessionId}.jsonl`),
    JSON.stringify({ type: 'user', uuid: 'u-1', cwd: `/sessions/${VM}`, isSidechain: false, timestamp: '2026-12-08T10:00:00.000Z', message: { role: 'user', content: 'Placeholder ask' } }) + '\n',
  )
  return join(org, `local_${id}`, '.claude', 'projects')
}

describe('readCoworkRecords', () => {
  it("reads a record again once it changed: a new title or archive shows, and a removed record is gone", async () => {
    record('cw1', REF, { title: 'First title', isArchived: false }, 1_000_000)
    transcript('cw1', REF)
    expect(await readCoworkRecords(env)).toMatchObject([{ cliSessionId: REF, title: 'First title', archived: false }])

    record('cw1', REF, { title: 'Second title', isArchived: true }, 2_000_000)
    expect(await readCoworkRecords(env)).toMatchObject([{ cliSessionId: REF, title: 'Second title', archived: true }])
    expect(isKnownCoworkSession(REF, env)).toBe(true)

    rmSync(join(org, 'local_cw1.json'))
    expect(await readCoworkRecords(env)).toEqual([])
    expect(isKnownCoworkSession(REF, env)).toBe(false)
  })

  it('reads a session whose folder cannot be read as one with no transcript, logged once, and every other session as it is', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      record('cw1', REF)
      chmodSync(transcript('cw1', REF), 0o000)
      record('cw2', OTHER)
      transcript('cw2', OTHER)
      const byRef = async () => new Map((await readCoworkRecords(env)).map((r) => [r.cliSessionId, r]))
      const first = await byRef()
      expect(first.get(REF)).toMatchObject({ desktopSessionId: 'local_cw1', transcript: null })
      expect(first.get(OTHER)?.transcript?.path).toContain(OTHER)
      await byRef()
      expect(warn.mock.calls.filter(([m]) => String(m).includes('local_cw1'))).toHaveLength(1)
    } finally {
      warn.mockRestore()
    }
  })

  it('lists a session once its folder reads again, though its transcript is older than the cursor, and only once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      record('cw1', REF)
      const projects = transcript('cw1', REF)
      chmodSync(projects, 0o000)
      const source = claudeSource({ env, readHistory: (ref) => readClaudeHistory(ref, env), live: async () => null })
      // The backfill (from 0) cannot read it, and the cursor moves past its transcript.
      expect((await source.list(0, {})).map((s) => s.nativeRef)).toEqual([])
      const cursor = Date.now() + 60_000
      expect((await source.list(cursor, {})).map((s) => s.nativeRef)).toEqual([])
      // Opened again (its mtime unchanged): listed on the next scan, whatever the cursor.
      chmodSync(projects, 0o700)
      expect((await source.list(cursor, {})).map((s) => s.nativeRef)).toEqual([REF])
      // Listed, it follows the cursor again like any session.
      expect((await source.list(cursor, {})).map((s) => s.nativeRef)).toEqual([])
    } finally {
      warn.mockRestore()
    }
  })

  it("keeps the Claude listing and app state whole, and the other sessions' histories readable, while one Cowork session cannot be read", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      writeFileSync(
        join(root, 'projects', '-placeholder-code', `${CODE}.jsonl`),
        JSON.stringify({ type: 'user', cwd: '/placeholder/code', entrypoint: 'cli', isSidechain: false, message: { role: 'user', content: 'Code ask' } }) + '\n',
      )
      record('cw1', REF)
      chmodSync(transcript('cw1', REF), 0o000)
      const source = claudeSource({ env, readHistory: (ref) => readClaudeHistory(ref, env), live: async () => null })
      const state = await source.appState!()
      expect(state.get(REF)).toMatchObject({ desktopSessionId: 'local_cw1' })
      expect((await source.list(0, { appState: state })).map((s) => s.nativeRef)).toEqual([CODE])
      // A ref neither the projects folder nor a readable Cowork session has is no history, never a throw.
      expect(await readClaudeHistory(OTHER, env)).toBeNull()
      expect(await readClaudeHistory(REF, env)).toBeNull()
    } finally {
      warn.mockRestore()
    }
  })

  /** A session as the Claude app makes one now: a uuid id, its folder by the uuid's first 8 digits, in `parent`. */
  function current(parent: string, uuid: string, cliSessionId: string, { folder = true } = {}): string {
    mkdirSync(parent, { recursive: true })
    writeFileSync(join(parent, `local_${uuid}.json`), JSON.stringify({ sessionId: `local_${uuid}`, cliSessionId, title: 'Placeholder title', vmProcessName: VM }))
    const dir = join(parent, uuid.slice(0, 8), '.claude', 'projects', `-sessions-${VM}`)
    if (folder) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, `${cliSessionId}.jsonl`), JSON.stringify({ type: 'user', uuid: 'u-1', cwd: `/sessions/${VM}`, message: { role: 'user', content: 'Placeholder ask' } }) + '\n')
    }
    return dir
  }


  it("finds the transcript of a session the Claude app keeps in its short folder (the uuid's first 8 digits)", async () => {
    current(org, UUID_A, REF)
    const [r] = await readCoworkRecords(env)
    expect(r).toMatchObject({ desktopSessionId: `local_${UUID_A}`, cliSessionId: REF, sessionDir: join(org, 'a1b2c3d4') })
    expect(r!.transcript?.path).toBe(join(org, 'a1b2c3d4', '.claude', 'projects', `-sessions-${VM}`, `${REF}.jsonl`))
  })

  it("reads agent sessions, kept one folder down in the org's agent folder", async () => {
    current(join(org, 'agent'), UUID_B, OTHER)
    const [r] = await readCoworkRecords(env)
    expect(r).toMatchObject({ desktopSessionId: `local_${UUID_B}`, cliSessionId: OTHER, sessionDir: join(org, 'agent', 'b1b2c3d4') })
    expect(r!.transcript?.path).toContain(join('agent', 'b1b2c3d4'))
  })

  it('finds the transcript once the app makes the folder, though the record was read before and has not changed since', async () => {
    const dir = current(org, UUID_A, REF, { folder: false })
    expect(await readCoworkRecords(env)).toMatchObject([{ transcript: null }])
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${REF}.jsonl`), '{}\n')
    expect((await readCoworkRecords(env))[0]!.transcript?.path).toBe(join(dir, `${REF}.jsonl`))
  })

  it('keeps reading an older session from its full-name folder when both names exist', async () => {
    current(org, UUID_A, REF, { folder: false })
    const full = join(org, `local_${UUID_A}`, '.claude', 'projects', `-sessions-${VM}`)
    mkdirSync(full, { recursive: true })
    writeFileSync(join(full, `${REF}.jsonl`), '{}\n')
    mkdirSync(join(org, 'a1b2c3d4'), { recursive: true })
    expect((await readCoworkRecords(env))[0]!.transcript?.path).toBe(join(full, `${REF}.jsonl`))
  })

  it('reads one record per Claude Code session, the one with the newest transcript, when two name it', async () => {
    current(org, UUID_A, REF)
    const agentDir = current(join(org, 'agent'), UUID_B, REF)
    const newer = join(agentDir, `${REF}.jsonl`)
    utimesSync(newer, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000))
    const records = await readCoworkRecords(env)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ desktopSessionId: `local_${UUID_B}`, transcript: { path: newer } })
  })

  it("lists a current-layout session on the Board through the Claude source", async () => {
    current(org, UUID_A, REF)
    current(join(org, 'agent'), UUID_B, OTHER)
    const source = claudeSource({ env, readHistory: (ref) => readClaudeHistory(ref, env), live: async () => null })
    expect((await source.list(0, {})).map((s) => s.nativeRef).sort()).toEqual([REF, OTHER].sort())
  })
})

describe('isCoworkSessionWrite', () => {
  it('takes record and transcript writes in either folder name and in the agent folder, and nothing else', () => {
    for (const rel of [
      `acct/org/local_${UUID_A}.json`,
      'acct/org/scheduled-tasks.json',
      `acct/org/local_${UUID_A}/.claude/projects/-sessions-vm/x.jsonl`,
      'acct/org/a1b2c3d4/.claude/projects/-sessions-vm/x.jsonl',
      `acct/org/agent/local_${UUID_A}.json`,
      'acct/org/agent/a1b2c3d4/.claude/projects/-sessions-vm/x.jsonl',
    ])
      expect(isCoworkSessionWrite(rel)).toBe(true)
    for (const rel of [
      'acct/org/a1b2c3d4/.claude/backups/state.json',
      'acct/org/a1b2c3d4/outputs/report.md',
      'acct/org/agent/scheduled-tasks.json',
      'acct/org/cowork_plugins/installed_plugins.json',
    ])
      expect(isCoworkSessionWrite(rel)).toBe(false)
  })
})
