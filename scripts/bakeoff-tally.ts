/** `pnpm bakeoff:tally <picks.json>`: resolves pasted Copy picks JSON against that run's results.json. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { orbitHome } from '../src/main/paths.ts'
import { tally, type PicksPayload } from './bakeoff/tally.ts'

const file = process.argv[2]
if (!file) throw new Error('usage: pnpm bakeoff:tally <picks.json>')
const payload = JSON.parse(readFileSync(file, 'utf8')) as PicksPayload
const results = JSON.parse(readFileSync(join(orbitHome(), 'bakeoff', payload.run, 'results.json'), 'utf8'))
console.log(JSON.stringify(tally(results.rows, payload)))
