/**
 * Housekeeping bake-off: runs title, update and decision on both backends over 12 recent sessions and writes an
 * A/B report to <Orbit's data root>/bakeoff/<date>/report.html with results.json (the A/B mapping) beside it.
 * Run with `pnpm bakeoff`. Reads transcripts read-only; never writes into the repo.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createHousekeeper } from '../src/main/housekeeping/index.ts'
import { orbitHome } from '../src/main/paths.ts'
import { renderReport } from './bakeoff/report.html.ts'
import { runBakeoff, summarize } from './bakeoff/run.ts'
import { sampleSessions } from './bakeoff/sessions.ts'

function runId(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

const sessions = sampleSessions({
  claudeRoot: join(homedir(), '.claude/projects'),
  codexRoot: join(homedir(), '.codex/sessions'),
})
if (sessions.length === 0) throw new Error('no usable sessions found')
const id = runId()
const dir = join(orbitHome(), 'bakeoff', id)
mkdirSync(dir, { recursive: true })

const rows = await runBakeoff(sessions, {
  housekeepers: { claude: createHousekeeper('claude')!, codex: createHousekeeper('codex')! },
  onRow: (r, done, total) =>
    console.log(`${done}/${total} ${r.id} A:${r.A.error ? 'error' : 'ok'} B:${r.B.error ? 'error' : 'ok'}`),
})
const summary = summarize(rows)
writeFileSync(join(dir, 'results.json'), JSON.stringify({ run: id, summary, sessions: sessions.length, rows }, null, 2))
writeFileSync(join(dir, 'report.html'), renderReport(id, rows))
console.log(`report: ${join(dir, 'report.html')}`)
console.log(JSON.stringify(summary))
