// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dbPath } from '../../../src/main/paths'
import { openDb } from '../../../src/main/store/db'
import { getGoalMeta, goalExists } from '../../../src/main/store/goals'
import { getSetting, setSetting } from '../../../src/main/store/settings'
import { insertGoal } from '../goalRow'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-test-'))
  process.env['ORBIT_HOME'] = root
})
afterEach(() => {
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

describe('goals kept from before goals were removed', () => {
  it('getGoalMeta reads the title and home folder; an unknown goal is null', () => {
    const db = openDb(dbPath())
    const g = insertGoal(db, { title: 'Pricing' })
    expect(getGoalMeta(db, g.id)).toEqual({ title: 'Pricing', homeFolder: g.homeFolder })
    expect(getGoalMeta(db, 'nope')).toBeNull()
    db.close()
  })

  it('goalExists says whether a goal row is there', () => {
    const db = openDb(dbPath())
    const g = insertGoal(db, { title: 'Pricing' })
    expect(goalExists(db, g.id)).toBe(true)
    expect(goalExists(db, 'nope')).toBe(false)
    db.close()
  })

  it('settings round trip and overwrite', () => {
    const db = openDb(dbPath())
    expect(getSetting(db, 'k')).toBeNull()
    setSetting(db, 'k', 'v1')
    setSetting(db, 'k', 'v2')
    expect(getSetting(db, 'k')).toBe('v2')
    db.close()
  })
})
