// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { pinForYouProvider, readForYouSettings } from '../../../src/main/foryou/settings'
import { dbPath } from '../../../src/main/paths'
import { openDb } from '../../../src/main/store/db'
import { getSetting, setSetting } from '../../../src/main/store/settings'
import { AGENT_PREFERRED_KEY, type DetectedAgents, everyAgent } from '../../../src/shared/agents'
import { FOR_YOU_DEFAULTS, FOR_YOU_MODEL_KEY, FOR_YOU_PROVIDER_KEY } from '../../../src/shared/foryou'
import { HOUSEKEEPING_KEY } from '../../../src/shared/housekeeping'

const ALL: DetectedAgents = everyAgent('installed')

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-foryou-settings-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

describe('readForYouSettings follows the preferred agent', () => {
  it('unset and no detection: Claude, as before', () => {
    expect(readForYouSettings(db)).toEqual({ mode: 'edits', provider: 'claude', model: FOR_YOU_DEFAULTS.claude.model })
  })

  it('unset follows the preferred agent, not housekeeping', () => {
    setSetting(db, AGENT_PREFERRED_KEY, 'gemini')
    setSetting(db, HOUSEKEEPING_KEY, 'codex')
    expect(readForYouSettings(db, ALL)).toEqual({ mode: 'edits', provider: 'gemini', model: FOR_YOU_DEFAULTS.gemini.model })
    setSetting(db, AGENT_PREFERRED_KEY, 'codex')
    expect(readForYouSettings(db, ALL)).toMatchObject({ provider: 'codex', model: FOR_YOU_DEFAULTS.codex.model })
  })

  it('unset with no preferred agent picks the first installed one', () => {
    expect(readForYouSettings(db, { claude: 'missing', codex: 'installed', gemini: 'installed', copilot: 'missing' })).toMatchObject({ provider: 'codex' })
  })

  it('a stored provider wins while it is installed or unknown', () => {
    setSetting(db, AGENT_PREFERRED_KEY, 'claude')
    setSetting(db, FOR_YOU_PROVIDER_KEY, 'codex')
    setSetting(db, FOR_YOU_MODEL_KEY, 'gpt-6.2-sol')
    expect(readForYouSettings(db, ALL)).toMatchObject({ provider: 'codex', model: 'gpt-6.2-sol' })
    expect(readForYouSettings(db, { ...ALL, codex: 'unknown' })).toMatchObject({ provider: 'codex', model: 'gpt-6.2-sol' })
  })

  it('a stored provider that is missing falls back to the preferred agent and keeps its stored value', () => {
    setSetting(db, AGENT_PREFERRED_KEY, 'claude')
    setSetting(db, FOR_YOU_PROVIDER_KEY, 'codex')
    setSetting(db, FOR_YOU_MODEL_KEY, 'gpt-6.2-sol')
    const missing = { ...ALL, codex: 'missing' as const }
    expect(readForYouSettings(db, missing)).toEqual({ mode: 'edits', provider: 'claude', model: FOR_YOU_DEFAULTS.claude.model })
    // Running on the fallback pins nothing over the stored choice, so reinstalling restores it.
    pinForYouProvider(db, 'claude')
    expect(getSetting(db, FOR_YOU_PROVIDER_KEY)).toBe('codex')
    expect(readForYouSettings(db, ALL)).toMatchObject({ provider: 'codex', model: 'gpt-6.2-sol' })
  })

  it('a stored preferred agent that is missing is not used: the first installed one is', () => {
    setSetting(db, AGENT_PREFERRED_KEY, 'gemini')
    expect(readForYouSettings(db, { claude: 'missing', codex: 'installed', gemini: 'missing', copilot: 'missing' })).toMatchObject({ provider: 'codex' })
  })
})
