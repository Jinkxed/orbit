// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { refreshVortexIcon } from '../../src/main/dockIcon'
import { Notifications } from '../../src/main/notifications'
import { openDb } from '../../src/main/store/db'
import { getSetting, setSetting } from '../../src/main/store/settings'

const repair = vi.fn(async () => {})
let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-icon-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
  repair.mockClear()
})

const open = () => openDb(join(dir, 'orbit.db'))

async function launch(version: string, setup = false) {
  const db = open()
  try {
    if (setup) setSetting(db, 'onboarding.done', '1')
    const history = () => ({ releases: [{ version, date: '2026-12-10', notes: ['Example'] }], error: null })
    const release = new Notifications(db, version, history).noteLaunch()
    if (release) await refreshVortexIcon(db, release, repair)
    return getSetting(db, 'orbit.vortexIcon')
  } finally {
    db.close()
  }
}

it.each([
  ['notifications.firstSeenVersion', '0.1.100'],
  ['orbit.lastQuitAt', '123456789'],
] as const)('uses %s to recognize an upgrade and refreshes once across releases and relaunches', async (key, value) => {
  const db = open()
  setSetting(db, key, value)
  db.close()
  await launch('0.0.0-dryrun')
  expect(repair).not.toHaveBeenCalled()
  await launch('0.1.300')
  await launch('0.1.300')
  await launch('0.1.301')
  expect(repair).toHaveBeenCalledTimes(1)
})

it('repairs pins even if the old running-icon refresh was marked complete', async () => {
  const db = open()
  setSetting(db, 'notifications.firstSeenVersion', '0.1.119')
  setSetting(db, 'orbit.vortexIcon', '1')
  db.close()
  expect(await launch('0.1.302')).toBe('pin')
  await launch('0.1.303')
  expect(repair).toHaveBeenCalledTimes(1)
})

it('leaves a fresh install alone, including after setup and later updates', async () => {
  await launch('0.1.300')
  await launch('0.1.301', true)
  expect(repair).not.toHaveBeenCalled()
})

it('includes older installs without release history and retries when the helper fails', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  repair.mockRejectedValueOnce(new Error('changed'))
  expect(await launch('0.1.300', true)).toBeNull()
  expect(await launch('0.1.300')).toBe('pin')
  expect(repair).toHaveBeenCalledTimes(2)
})
