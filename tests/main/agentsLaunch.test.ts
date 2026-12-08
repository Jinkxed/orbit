// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { applyAutoPick, createAgents, providerShown, readPreferredAgent, readSetupState } from '../../src/main/agents'
import { dbPath } from '../../src/main/paths'
import { openDb } from '../../src/main/store/db'
import { getSetting, setSetting } from '../../src/main/store/settings'
import { AGENT_PREFERRED_KEY, type DetectedAgents, everyAgent, HIDDEN_KEY } from '../../src/shared/agents'

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-agents-launch-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const only = (agent: 'claude' | 'codex' | 'gemini'): DetectedAgents => ({
  claude: 'missing',
  codex: 'missing',
  gemini: 'missing',
  [agent]: 'installed',
})

describe('applyAutoPick', () => {
  it('writes the one installed agent when none is preferred', () => {
    expect(applyAutoPick(db, only('codex'))).toBe('codex')
    expect(getSetting(db, AGENT_PREFERRED_KEY)).toBe('codex')
  })

  it('rewrites a stale preferred agent when exactly one other is installed', () => {
    setSetting(db, AGENT_PREFERRED_KEY, 'gemini')
    expect(applyAutoPick(db, only('claude'))).toBe('claude')
    expect(getSetting(db, AGENT_PREFERRED_KEY)).toBe('claude')
  })

  it('writes nothing while an agent is unknown (pending)', () => {
    expect(applyAutoPick(db, { claude: 'installed', codex: 'unknown', gemini: 'missing' })).toBeNull()
    expect(getSetting(db, AGENT_PREFERRED_KEY)).toBeNull()
  })

  it('writes nothing when there is a choice to make', () => {
    expect(applyAutoPick(db, { claude: 'installed', codex: 'installed', gemini: 'missing' })).toBeNull()
    expect(getSetting(db, AGENT_PREFERRED_KEY)).toBeNull()
    setSetting(db, AGENT_PREFERRED_KEY, 'gemini')
    expect(applyAutoPick(db, { claude: 'installed', codex: 'installed', gemini: 'missing' })).toBeNull()
    expect(getSetting(db, AGENT_PREFERRED_KEY)).toBe('gemini')
  })

  it('leaves a usable preferred agent alone (ready)', () => {
    setSetting(db, AGENT_PREFERRED_KEY, 'codex')
    expect(applyAutoPick(db, everyAgent('installed'))).toBeNull()
    expect(getSetting(db, AGENT_PREFERRED_KEY)).toBe('codex')
  })

  it('writes nothing when no agent is installed (none)', () => {
    expect(applyAutoPick(db, everyAgent('missing'))).toBeNull()
    expect(getSetting(db, AGENT_PREFERRED_KEY)).toBeNull()
  })
})

describe('createAgents', () => {
  /** A detector that answers `found` and records each fresh flag. */
  const detector = (found: DetectedAgents) => {
    let current: DetectedAgents | null = null
    const calls: (boolean | undefined)[] = []
    return {
      calls,
      current: () => current,
      detect: async (fresh?: boolean) => {
        calls.push(fresh)
        current = found
        return found
      },
    }
  }

  it('answers the detection with the preferred agent as stored after the auto-pick', async () => {
    const d = detector(only('gemini'))
    const agents = createAgents(db, d)
    expect(agents.current()).toBeNull()
    expect(await agents.detect()).toEqual({ detected: only('gemini'), preferred: 'gemini' })
    expect(getSetting(db, AGENT_PREFERRED_KEY)).toBe('gemini')
    expect(agents.current()).toEqual(only('gemini'))
    await agents.detect(true)
    expect(d.calls).toEqual([undefined, true])
  })

  it('answers the stored preferred agent as it is when there is a choice, and null when none is stored', async () => {
    const two: DetectedAgents = { claude: 'installed', codex: 'installed', gemini: 'missing' }
    expect(await createAgents(db, detector(two)).detect()).toEqual({ detected: two, preferred: null })
    setSetting(db, AGENT_PREFERRED_KEY, 'codex')
    expect(await createAgents(db, detector(two)).detect()).toEqual({ detected: two, preferred: 'codex' })
  })
})

describe('hidden providers', () => {
  const hide = (...providers: string[]) => setSetting(db, HIDDEN_KEY, JSON.stringify(providers))

  it('a stored preferred agent that is hidden resolves to another installed agent', () => {
    setSetting(db, AGENT_PREFERRED_KEY, 'codex')
    expect(readPreferredAgent(db, everyAgent('installed'))).toBe('codex')
    hide('codex')
    expect(readPreferredAgent(db, everyAgent('installed'))).toBe('claude')
    expect(readSetupState(db, everyAgent('installed'))).toEqual({ kind: 'choose', installed: ['claude', 'gemini'], stale: 'codex' })
  })

  it('auto-picks the one installed agent left when the other is hidden', () => {
    const two: DetectedAgents = { claude: 'installed', codex: 'installed', gemini: 'missing' }
    hide('codex')
    expect(applyAutoPick(db, two)).toBe('claude')
    expect(getSetting(db, AGENT_PREFERRED_KEY)).toBe('claude')
  })

  it('reads the hidden set on every call, so a change applies at once', () => {
    const two: DetectedAgents = { claude: 'installed', codex: 'installed', gemini: 'missing' }
    expect(readSetupState(db, two).kind).toBe('choose')
    hide('claude')
    expect(readSetupState(db, two)).toEqual({ kind: 'auto', agent: 'codex' })
    hide()
    expect(readSetupState(db, two).kind).toBe('choose')
  })

  it('never hides the last installed agent: hiding every installed one hides none', async () => {
    const two: DetectedAgents = { claude: 'installed', codex: 'installed', gemini: 'missing' }
    setSetting(db, AGENT_PREFERRED_KEY, 'codex')
    hide('claude', 'codex')
    expect(readPreferredAgent(db, two)).toBe('codex')
    expect(readSetupState(db, two)).toEqual({ kind: 'ready', agent: 'codex' })
    const agents = createAgents(db, { current: () => two, detect: async () => two })
    expect(agents.current()).toEqual(two)

    const one: DetectedAgents = { claude: 'missing', codex: 'installed', gemini: 'missing' }
    db.prepare('DELETE FROM settings WHERE key = ?').run(AGENT_PREFERRED_KEY)
    hide('codex')
    expect(readSetupState(db, one)).toEqual({ kind: 'auto', agent: 'codex' })
    expect(readPreferredAgent(db, one)).toBe('codex')
  })

  it('detect() answers the raw detection, and current() the detection with hidden providers missing', async () => {
    hide('gemini')
    const found = everyAgent('installed')
    const agents = createAgents(db, { current: () => found, detect: async () => found })
    expect((await agents.detect()).detected).toEqual(found)
    expect(agents.current()).toEqual({ claude: 'installed', codex: 'installed', gemini: 'missing' })
  })
})

describe('the dot', () => {
  it('is never auto-picked or kept as the preferred agent, even when stored as one', () => {
    setSetting(db, AGENT_PREFERRED_KEY, 'dot')
    expect(readPreferredAgent(db, only('gemini'))).toBe('gemini')
    expect(applyAutoPick(db, only('gemini'))).toBe('gemini')
    expect(getSetting(db, AGENT_PREFERRED_KEY)).toBe('gemini')
  })

  it('can always take what Orbit held for it: it is neither detected nor hidden', () => {
    setSetting(db, HIDDEN_KEY, JSON.stringify(['codex', 'dot']))
    const before = providerShown(db, { current: () => null })
    expect(before('dot')).toBe(true)
    expect(before('codex')).toBe(false)
    const after = providerShown(db, { current: () => everyAgent('missing') })
    expect(after('dot')).toBe(true)
    expect(after('claude')).toBe(false)
  })
})
