// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { refreshVortexIcon } from '../../src/main/dockIcon'
import { Notifications } from '../../src/main/notifications'
import { openDb } from '../../src/main/store/db'
import { setSetting } from '../../src/main/store/settings'

const { read, set, reset } = vi.hoisted(() => ({
  read: vi.fn(() => ({ isEmpty: (): boolean => false })),
  set: vi.fn(),
  reset: vi.fn(() => ({})),
}))
vi.mock('electron', () => ({ app: { dock: { setIcon: set } }, nativeImage: { createFromNamedImage: read, createEmpty: reset } }))

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-icon-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

function launch(version: string, setup = false) {
  const db = openDb(join(dir, 'orbit.db'))
  try {
    if (setup) setSetting(db, 'onboarding.done', '1')
    const history = () => ({ releases: [{ version, date: '2026-12-10', notes: ['Example'] }], error: null })
    const release = new Notifications(db, version, history).noteLaunch()
    if (release) refreshVortexIcon(db, release)
  } finally {
    db.close()
  }
}

it.each([
  ['notifications.firstSeenVersion', '0.1.100'],
  ['orbit.lastQuitAt', '123456789'],
] as const)('uses %s to recognize an upgrade and refreshes once across releases and relaunches', (key, value) => {
  const db = openDb(join(dir, 'orbit.db'))
  setSetting(db, key, value)
  db.close()
  launch('0.0.0-dryrun')
  expect(read).not.toHaveBeenCalled()
  launch('0.1.300')
  launch('0.1.300')
  launch('0.1.301')
  expect(read.mock.calls).toEqual([['NSApplicationIcon']])
  expect(set.mock.calls).toEqual([[read.mock.results[0].value], [reset.mock.results[0].value]])
})

it('leaves a fresh install alone, including after setup and later updates', () => {
  launch('0.1.300')
  launch('0.1.301', true)
  expect(read).not.toHaveBeenCalled()
  expect(set).not.toHaveBeenCalled()
})

it('includes older installs without release history and retries a failed refresh without interrupting launch', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  read.mockReturnValueOnce({ isEmpty: () => true })
  launch('0.1.300', true)
  expect(set).not.toHaveBeenCalled()
  launch('0.1.300')
  expect(read).toHaveBeenCalledTimes(2)
  expect(set).toHaveBeenCalledTimes(2)
})
