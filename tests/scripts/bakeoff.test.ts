import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { renderReport } from '../../scripts/bakeoff/report.html'
import { assignSides, runBakeoff, summarize } from '../../scripts/bakeoff/run'
import { tally } from '../../scripts/bakeoff/tally'
import { extractClaude, extractCodex, sampleSessions } from '../../scripts/bakeoff/sessions'
import type { Housekeeper, HousekeepingBackend } from '../../src/main/housekeeping/index'
import { agentMessageBlock } from '../../src/shared/untrusted'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'bakeoff-test-'))
  dirs.push(d)
  return d
}

const jl = (...rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n'

function claudeSession(cwd: string, user = 'Plan the migration', assistant = 'Done, migration planned.') {
  return jl(
    { type: 'user', cwd, message: { role: 'user', content: '<system-reminder>ignore</system-reminder>' } },
    { type: 'user', cwd, message: { role: 'user', content: user } },
    { type: 'assistant', cwd, message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'SECRET' } }] } },
    { type: 'user', cwd, message: { role: 'user', content: [{ type: 'tool_result', content: 'SECRET OUTPUT' }] } },
    { type: 'assistant', cwd, message: { role: 'assistant', content: [{ type: 'text', text: 'Working on it.' }] } },
    { type: 'assistant', cwd, message: { role: 'assistant', content: [{ type: 'text', text: assistant }] } },
  )
}

function codexSession(cwd: string, user = 'Fix the flaky test', assistant = 'Fixed the flaky test.', meta: object = {}) {
  return jl(
    { type: 'session_meta', payload: { cwd, thread_source: 'user', source: 'vscode', ...meta } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions\nstuff' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: user }] } },
    { type: 'response_item', payload: { type: 'function_call', name: 'exec', arguments: 'SECRET' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: assistant }] } },
  )
}

function put(root: string, rel: string, body: string, mtimeSec: number) {
  const p = join(root, rel)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, body)
  utimesSync(p, mtimeSec, mtimeSec)
}

describe('session sampler', () => {
  it('skips orbit probe and tmp folders', () => {
    const claudeRoot = tmp()
    const codexRoot = tmp()
    put(claudeRoot, 'a/real.jsonl', claudeSession('/Users/x/work/roadmap'), 1000)
    put(claudeRoot, 'b/probe.jsonl', claudeSession('/Users/x/Documents/github/orbit-probe'), 3000)
    put(claudeRoot, 'c/tmp.jsonl', claudeSession('/private/tmp/claude-1/foo'), 3000)
    put(claudeRoot, 'd/var.jsonl', claudeSession('/private/var/folders/zz/T/x'), 3000)
    put(claudeRoot, 'e/scratch.jsonl', claudeSession('/Users/x/p/scratchpad/y'), 3000)
    put(claudeRoot, 'f/cockpit.jsonl', claudeSession('/Users/x/cockpit-probe'), 3000)
    put(codexRoot, '2026/11/25/ok.jsonl', codexSession('/Users/x/work/legal'), 1000)
    put(codexRoot, '2026/11/25/guardian.jsonl', codexSession('/Users/x/work/g', 'u', 'a', { thread_source: 'guardian_review' }), 3000)
    put(codexRoot, '2026/11/25/sub.jsonl', codexSession('/Users/x/work/s', 'u', 'a', { source: { subagent: 'review' } }), 3000)
    put(codexRoot, '2026/11/25/tmp.jsonl', codexSession('/tmp/foo'), 3000)

    const out = sampleSessions({ claudeRoot, codexRoot })
    expect(out.map((s) => [s.backend, s.folder])).toEqual([
      ['claude', 'roadmap'],
      ['codex', 'legal'],
    ])
  })

  it('takes the most recent sessions by mtime, capped per backend', () => {
    const claudeRoot = tmp()
    for (let i = 1; i <= 8; i++) put(claudeRoot, `p/s${i}.jsonl`, claudeSession(`/Users/x/w${i}`), i * 1000)
    const out = sampleSessions({ claudeRoot, codexRoot: tmp(), perBackend: 6 })
    expect(out.map((s) => s.folder)).toEqual(['w8', 'w7', 'w6', 'w5', 'w4', 'w3'])
  })
})

describe('transcript extraction', () => {
  it('extracts first user and last assistant text from a claude jsonl fixture and a codex rollout fixture', () => {
    expect(extractClaude(claudeSession('/Users/x/a', 'Plan the migration', 'All planned.'))).toEqual({
      cwd: '/Users/x/a',
      firstUser: 'Plan the migration',
      lastAssistant: 'All planned.',
    })
    expect(extractCodex(codexSession('/Users/x/b', 'Fix the flaky test', 'Fixed it.'))).toEqual({
      cwd: '/Users/x/b',
      firstUser: 'Fix the flaky test',
      lastAssistant: 'Fixed it.',
    })
  })

  it('never includes tool payloads and needs one user and one assistant message', () => {
    const c = extractClaude(claudeSession('/Users/x/a'))!
    expect(JSON.stringify(c)).not.toContain('SECRET')
    expect(JSON.stringify(extractCodex(codexSession('/Users/x/b'))!)).not.toContain('SECRET')
    expect(extractClaude(jl({ type: 'user', cwd: '/x', message: { content: 'hi' } }))).toBeNull()
    expect(extractCodex(jl({ type: 'session_meta', payload: { cwd: '/x', thread_source: 'user' } }))).toBeNull()
  })
})

const word = (b: HousekeepingBackend) => (b === 'claude' ? 'alpha' : 'beta')

function fakeHk(backend: HousekeepingBackend, fail = false): Housekeeper {
  return {
    backend,
    async run(task) {
      if (fail) throw new Error(`${backend} exited with code 1: ${backend} app-server exploded`)
      const value = task === 'title' ? { title: `${word(backend)} title` } : { waiting: backend === 'claude' }
      return { value: value as never, model: 'm', backend, ms: backend === 'claude' ? 100 : 300 }
    },
  }
}

const sample = (n: number) => ({ backend: 'claude' as const, folder: `f${n}`, date: '2026-11-25', firstUser: 'x'.repeat(500), lastAssistant: 'done' })

describe('bake-off run and report', () => {
  it("sends each task Orbit's own input: the title the raw message, waiting the agent's message fenced as data", async () => {
    const inputs: [string, string][] = []
    const recording = (backend: HousekeepingBackend): Housekeeper => ({
      ...fakeHk(backend),
      async run(task, input) {
        inputs.push([task, input])
        return fakeHk(backend).run(task, input)
      },
    })
    await runBakeoff([sample(1)], { housekeepers: { claude: recording('claude'), codex: recording('codex') } })
    expect(inputs).toEqual([
      ['title', 'x'.repeat(500)],
      ['title', 'x'.repeat(500)],
      ['waiting', agentMessageBlock('done')],
      ['waiting', agentMessageBlock('done')],
    ])
  })

  it('randomizes A/B per row and records the mapping', async () => {
    const seq = [0.1, 0.9, 0.1, 0.9, 0.1, 0.9]
    let i = 0
    const rows = await runBakeoff([sample(1), sample(2)], {
      housekeepers: { claude: fakeHk('claude'), codex: fakeHk('codex') },
      rng: () => seq[i++ % seq.length]!,
    })
    expect(rows).toHaveLength(4)
    expect(rows.map((r) => r.task)).toEqual(['title', 'waiting', 'title', 'waiting'])
    expect(rows.map((r) => r.mapping.A)).toEqual(['claude', 'codex', 'claude', 'codex'])
    for (const r of rows) {
      if (r.task === 'title') {
        expect(r.A.text).toBe(`${word(r.mapping.A)} title`)
        expect(r.B.text).toBe(`${word(r.mapping.B)} title`)
      } else {
        expect(r.A.text).toBe(`waiting: ${r.mapping.A === 'claude'}`)
        expect(r.B.text).toBe(`waiting: ${r.mapping.B === 'claude'}`)
      }
      expect(r.inputPreview).toHaveLength(r.task === 'title' ? 200 : 4)
    }
    expect(assignSides(() => 0.2)).toEqual({ A: 'claude', B: 'codex' })
    expect(assignSides(() => 0.8)).toEqual({ A: 'codex', B: 'claude' })
  })

  it('records a failed call in the row and keeps going', async () => {
    const rows = await runBakeoff([sample(1), sample(2)], {
      housekeepers: { claude: fakeHk('claude'), codex: fakeHk('codex', true) },
    })
    expect(rows).toHaveLength(4)
    const codex = rows.map((r) => (r.mapping.A === 'codex' ? r.A : r.B))
    expect(codex.every((c) => c.error === 'codex exited with code 1: codex app-server exploded' && c.text === null)).toBe(true)
    expect(summarize(rows)).toEqual({
      claude: { ok: 4, errored: 0, medianMs: 100 },
      codex: { ok: 0, errored: 4, medianMs: null },
    })
  })

  it('renders a page with the outputs, errors and picks but no backend names or mapping', async () => {
    const rows = await runBakeoff([sample(1)], {
      housekeepers: { claude: fakeHk('claude'), codex: fakeHk('codex', true) },
    })
    const html = renderReport('2026-11-25-1200', rows)
    expect(html).toContain('f1')
    expect(html).toContain('Failed')
    expect(html).not.toContain('exploded')
    expect(html).toContain('Copy picks')
    expect(html).toContain('localStorage')
    const page = html.replace(/<details>[\s\S]*?<\/details>/, '')
    expect(page).not.toMatch(/mapping/i)
    const body = page.replace(/<div class="prev">[\s\S]*?<\/div>/g, '').replace(/<script>[\s\S]*?<\/script>/, '')
    expect(body).not.toMatch(/claude|codex/i)
    expect(page).not.toMatch(/["']claude["']|["']codex["']/)
    expect(page).not.toMatch(/—/)
  })
})

describe('sampler segment rules and folder cap', () => {
  it('matches skip rules on path segments, not substrings', () => {
    const claudeRoot = tmp()
    put(claudeRoot, 'a/1.jsonl', claudeSession('/Users/x/attmpt/orbit'), 1000)
    put(claudeRoot, 'a/2.jsonl', claudeSession('/Users/x/my-orbit-notes'), 1001)
    put(claudeRoot, 'a/3.jsonl', claudeSession('/Users/x/orbit-probe/sub'), 3000)
    put(claudeRoot, 'a/4.jsonl', claudeSession('/Users/x/scratchpads'), 1002)
    const out = sampleSessions({ claudeRoot, codexRoot: tmp() })
    expect(out.map((s) => s.folder).sort()).toEqual(['attmpt/orbit'.split('/')[1], 'my-orbit-notes', 'scratchpads'].sort())
  })

  it('keeps at most 2 sessions per folder', () => {
    const claudeRoot = tmp()
    for (let i = 1; i <= 5; i++) put(claudeRoot, `p/a${i}.jsonl`, claudeSession('/Users/x/same'), 5000 + i)
    for (let i = 1; i <= 4; i++) put(claudeRoot, `p/b${i}.jsonl`, claudeSession(`/Users/x/other${i}`), 1000 + i)
    const out = sampleSessions({ claudeRoot, codexRoot: tmp() })
    expect(out.filter((s) => s.folder === 'same')).toHaveLength(2)
    expect(new Set(out.map((s) => s.folder)).size).toBeGreaterThanOrEqual(3)
  })
})

describe('tally', () => {
  it('resolves A/B/tie picks through each row mapping', () => {
    const rows = [
      { id: 'r1', mapping: { A: 'claude', B: 'codex' } },
      { id: 'r2', mapping: { A: 'codex', B: 'claude' } },
      { id: 'r3', mapping: { A: 'claude', B: 'codex' } },
      { id: 'r4', mapping: { A: 'claude', B: 'codex' } },
    ] as const
    const t = tally([...rows], { run: 'x', overall: 'claude', picks: { r1: 'A', r2: 'A', r3: 'tie' } })
    expect(t).toEqual({ claude: 1, codex: 1, tie: 1, unpicked: 1, overall: 'claude' })
  })
})
