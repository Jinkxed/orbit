/**
 * `pnpm move-data-root [--replace]`: moves Orbit's data from ~/Documents/orbit to its data root (~/Library/Application
 * Support/Orbit/Data, or ORBIT_HOME), once, with Orbit quit. Orbit itself never reads ~/Documents. It refuses when the
 * data root already exists; `--replace` sets that folder aside (never deleted) first. See src/main/dataRootMove.ts for
 * what it refuses and how it undoes a failed move.
 */
import { DataRootUndoFailed, moveDataRoot } from '../src/main/dataRootMove.ts'
import { legacyOrbitHome, orbitHome } from '../src/main/paths.ts'
import { errorMessage } from '../src/shared/errors.ts'

const [from, to] = [legacyOrbitHome(), orbitHome()]
try {
  const move = moveDataRoot(from, to, { replace: process.argv.slice(2).includes('--replace') })
  if (move.kind === 'refused') {
    console.error(`move-data-root: ${move.message}`)
    process.exit(1)
  }
  if (move.kind === 'nothing') console.log(`move-data-root: nothing to move (${from} has no Orbit database); ${to} was not touched`)
  else {
    if (move.setAside) console.log(`move-data-root: set aside the existing ${to} as ${move.setAside}`)
    console.log(`move-data-root: moved ${move.entries.length} entries from ${from} to ${to}: ${move.entries.join(', ')}`)
    if (move.rewritten > 0) console.log(`move-data-root: ${move.rewritten} database rows now name ${to}`)
  }
} catch (err) {
  // A failed move is moved back first; only when that failed too are the folders elsewhere, said by the error.
  if (err instanceof DataRootUndoFailed) console.error(`move-data-root: failed, and was not moved back: ${err.message}. Put them back by hand.`)
  else console.error(`move-data-root: failed (a move that fails is moved back first, so ${from} and ${to} are as they were): ${errorMessage(err)}`)
  process.exit(1)
}
