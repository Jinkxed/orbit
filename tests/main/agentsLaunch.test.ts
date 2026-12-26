// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { applyAutoPick, createAgents, defaultAgentChoice, providerShown, readPreferredAgent, readSetupState } from '../../src/main/agents'
import { dbPath } from '../../src/main/paths'
import { openDb } from '../../src/main/store/db'
import { getSetting, setSetting } from '../../src/main/store/settings'
import { AGENT_DEFAULT_KEY, AGENT_PREFERRED_KEY, type DetectedAgents, everyAgent, HIDDEN_KEY, ONBOARDED_KEY, ONBOARDING_PENDING_KEY } from '../../src/shared/agents'
import { startingChoice } from '../../src/shared/models'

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
  copilot: 'missing',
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
    expect(applyAutoPick(db, { claude: 'installed', codex: 'unknown', gemini: 'missing', copilot: 'missing' })).toBeNull()
    expect(getSetting(db, AGENT_PREFERRED_KEY)).toBeNull()
  })

  it('writes nothing when there is a choice to make', () => {
    expect(applyAutoPick(db, { claude: 'installed', codex: 'installed', gemini: 'missing', copilot: 'missing' })).toBeNull()
    expect(getSetting(db, AGENT_PREFERRED_KEY)).toBeNull()
    setSetting(db, AGENT_PREFERRED_KEY, 'gemini')
    expect(applyAutoPick(db, { claude: 'installed', codex: 'installed', gemini: 'missing', copilot: 'missing' })).toBeNull()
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
    expect(await agents.detect()).toEqual({ detected: only('gemini'), preferred: 'gemini', onboarded: false })
    expect(getSetting(db, AGENT_PREFERRED_KEY)).toBe('gemini')
    expect(agents.current()).toEqual(only('gemini'))
    expect(agents.installed('codex')).toBe(false)
    expect(agents.installed('gemini')).toBe(true)
    await agents.detect(true)
    expect(d.calls).toEqual([undefined, true])
  })

  it('keeps a hidden provider installed for agent hours', async () => {
    const agents = createAgents(db, detector(everyAgent('installed')))
    await agents.detect()
    setSetting(db, HIDDEN_KEY, JSON.stringify(['codex']))
    expect(agents.current()?.codex).toBe('missing')
    expect(agents.installed('codex')).toBe(true)
  })

  it('answers the stored preferred agent as it is when there is a choice, and null when none is stored', async () => {
    const two: DetectedAgents = { claude: 'installed', codex: 'installed', gemini: 'missing', copilot: 'missing' }
    expect(await createAgents(db, detector(two)).detect()).toEqual({ detected: two, preferred: null, onboarded: false })
    setSetting(db, AGENT_PREFERRED_KEY, 'codex')
    expect(await createAgents(db, detector(two)).detect()).toEqual({ detected: two, preferred: 'codex', onboarded: true })
  })

  it("a first run's auto-pick does not count as setup finished: only the preferred agent stored at launch, or Continue, does", async () => {
    const agents = createAgents(db, detector(only('claude')))
    expect((await agents.detect()).onboarded).toBe(false)
    // Still a first run on a later answer, though the auto-pick stored Claude.
    expect(getSetting(db, AGENT_PREFERRED_KEY)).toBe('claude')
    expect((await agents.detect(true)).onboarded).toBe(false)
    // Setup's Continue stores the setting: answered at once, without a relaunch.
    setSetting(db, ONBOARDED_KEY, '1')
    expect((await agents.detect()).onboarded).toBe(true)
  })

  it("quitting a first run's setup after its auto-pick shows setup again on the next launch; Continue then finishes it", async () => {
    expect((await createAgents(db, detector(only('claude'))).detect()).onboarded).toBe(false)
    expect(getSetting(db, AGENT_PREFERRED_KEY)).toBe('claude')
    expect(getSetting(db, ONBOARDING_PENDING_KEY)).toBe('1')
    // The next launch: Claude is stored, but setup was never finished.
    const relaunched = createAgents(db, detector(only('claude')))
    expect((await relaunched.detect()).onboarded).toBe(false)
    // Setup's Continue (finishSetup) stores the setting and clears the marker.
    setSetting(db, ONBOARDED_KEY, '1')
    setSetting(db, ONBOARDING_PENDING_KEY, '0')
    expect((await relaunched.detect()).onboarded).toBe(true)
    expect((await createAgents(db, detector(only('claude'))).detect()).onboarded).toBe(true)
  })

  it('an auto-pick once setup is finished marks nothing pending', async () => {
    setSetting(db, ONBOARDED_KEY, '1')
    await createAgents(db, detector(only('codex'))).detect()
    expect(getSetting(db, AGENT_PREFERRED_KEY)).toBe('codex')
    expect(getSetting(db, ONBOARDING_PENDING_KEY)).toBeNull()
  })

  it('an Orbit from before the setting, with a preferred agent stored, counts as onboarded (no setup page after upgrading)', async () => {
    setSetting(db, AGENT_PREFERRED_KEY, 'codex')
    expect((await createAgents(db, detector(only('claude'))).detect()).onboarded).toBe(true)
    expect(getSetting(db, ONBOARDED_KEY)).toBeNull()
  })
})

describe('hidden providers', () => {
  const hide = (...providers: string[]) => setSetting(db, HIDDEN_KEY, JSON.stringify(providers))

  it('a stored preferred agent that is hidden resolves to another installed agent', () => {
    setSetting(db, AGENT_PREFERRED_KEY, 'codex')
    expect(readPreferredAgent(db, everyAgent('installed'))).toBe('codex')
    hide('codex')
    expect(readPreferredAgent(db, everyAgent('installed'))).toBe('claude')
    expect(readSetupState(db, everyAgent('installed'))).toEqual({ kind: 'choose', installed: ['claude', 'gemini', 'copilot'], stale: 'codex' })
  })

  it('a Settings default on a hidden provider starts the preferred agent’s model instead, as Home shows it', () => {
    // Saving a default stores its provider as the preferred agent.
    setSetting(db, AGENT_PREFERRED_KEY, 'codex')
    setSetting(db, AGENT_DEFAULT_KEY, JSON.stringify({ model: 'gpt-6.2-sol', effort: 'medium', fast: false }))
    expect(defaultAgentChoice(db, everyAgent('installed'))).toMatchObject({ provider: 'codex', model: 'gpt-6.2-sol', effort: 'medium' })
    hide('codex')
    expect(defaultAgentChoice(db, everyAgent('installed'))).toMatchObject({ provider: 'claude', model: startingChoice('claude').model })
  })

  it('an OpenRouter Settings default starts on OpenRouter, and with ChatGPT hidden gives way as Home shows it', () => {
    setSetting(db, AGENT_PREFERRED_KEY, 'codex')
    setSetting(db, AGENT_DEFAULT_KEY, JSON.stringify({ model: 'openrouter/auto-code', effort: null, fast: false }))
    expect(defaultAgentChoice(db, everyAgent('installed'))).toMatchObject({ provider: 'codex', model: 'openrouter/auto-code' })
    hide('codex')
    expect(defaultAgentChoice(db, everyAgent('installed'))).toMatchObject({ provider: 'claude', model: startingChoice('claude').model })
  })

  it('a default saved beside a hidden agent is dropped, though the agent that stands in offers its model, as Home shows it', () => {
    setSetting(db, AGENT_PREFERRED_KEY, 'codex')
    setSetting(db, AGENT_DEFAULT_KEY, JSON.stringify({ model: 'claude-haiku-5-5', effort: null, fast: false }))
    hide('codex')
    expect(startingChoice('claude').model).not.toBe('claude-haiku-5-5')
    expect(defaultAgentChoice(db, everyAgent('installed'))).toMatchObject({ provider: 'claude', model: startingChoice('claude').model })
  })

  it('a default that is not the preferred agent’s starts that agent’s own model, as Home shows it', () => {
    setSetting(db, AGENT_PREFERRED_KEY, 'claude')
    setSetting(db, AGENT_DEFAULT_KEY, JSON.stringify({ model: 'gpt-6.2-sol', effort: 'medium', fast: false }))
    expect(defaultAgentChoice(db, everyAgent('installed'))).toMatchObject({ provider: 'claude', model: startingChoice('claude').model })
  })

  it('auto-picks the one installed agent left when the other is hidden', () => {
    const two: DetectedAgents = { claude: 'installed', codex: 'installed', gemini: 'missing', copilot: 'missing' }
    hide('codex')
    expect(applyAutoPick(db, two)).toBe('claude')
    expect(getSetting(db, AGENT_PREFERRED_KEY)).toBe('claude')
  })

  it('reads the hidden set on every call, so a change applies at once', () => {
    const two: DetectedAgents = { claude: 'installed', codex: 'installed', gemini: 'missing', copilot: 'missing' }
    expect(readSetupState(db, two).kind).toBe('choose')
    hide('claude')
    expect(readSetupState(db, two)).toEqual({ kind: 'auto', agent: 'codex' })
    hide()
    expect(readSetupState(db, two).kind).toBe('choose')
  })

  it('never hides the last installed agent: hiding every installed one hides none', async () => {
    const two: DetectedAgents = { claude: 'installed', codex: 'installed', gemini: 'missing', copilot: 'missing' }
    setSetting(db, AGENT_PREFERRED_KEY, 'codex')
    hide('claude', 'codex')
    expect(readPreferredAgent(db, two)).toBe('codex')
    expect(readSetupState(db, two)).toEqual({ kind: 'ready', agent: 'codex' })
    const agents = createAgents(db, { current: () => two, detect: async () => two })
    expect(agents.current()).toEqual(two)

    const one: DetectedAgents = { claude: 'missing', codex: 'installed', gemini: 'missing', copilot: 'missing' }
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
    expect(agents.current()).toEqual({ claude: 'installed', codex: 'installed', gemini: 'missing', copilot: 'installed' })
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
