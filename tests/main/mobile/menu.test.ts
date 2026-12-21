// @vitest-environment node
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { MobileHost } from '../../../src/main/mobile/host'
import { mobileMenu } from '../../../src/main/mobile/menu'
import { deferred } from '../../deferred'
import { pilot } from './host'

const { show, encryption, decrypt, power } = vi.hoisted(() => ({
  show: vi.fn(), encryption: vi.fn(), decrypt: vi.fn(), power: { on: vi.fn(), off: vi.fn() },
}))
vi.mock('electron', () => ({
  app: { getAppPath: () => process.env.ORBIT_HOME },
  dialog: { showMessageBox: show },
  net: { isOnline: () => true },
  powerMonitor: power,
  safeStorage: { isAsyncEncryptionAvailable: encryption, decryptStringAsync: decrypt },
}))

it('shares native consent and cancellation across Settings and the menu and ignores stale actions', async () => {
  const h = await pilot()
  onTestFinished(h.dispose)
  const deps = { ...h.deps, claude: { currentRequest: () => undefined } }
  const changed = vi.fn()
  const bin = join(h.root, 'resources', 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'orbit-mobile'), '')
  expect(mobileMenu(deps, changed)).toBeUndefined()
  writeFileSync(join(bin, 'orbit-pairing'), '')
  const mobile = mobileMenu(deps, changed)!
  expect(mobile.item().label).toBe('Orbit for iPhone')
  const consent = deferred<{ response: number }>()
  const vault = deferred<boolean>()
  encryption.mockReturnValue(vault.promise)
  show.mockReturnValueOnce(consent.promise)
  const first = mobile.act('pair', 0)
  await mobile.act('pair', 0)
  expect(show).toHaveBeenCalledTimes(1)
  expect(show).toHaveBeenCalledWith(expect.objectContaining({ buttons: ['Show QR code', 'Cancel'], defaultId: 1 }))
  consent.resolve({ response: 1 })
  await first
  expect(encryption).not.toHaveBeenCalled()
  show.mockResolvedValue({ response: 0 })
  await mobile.act('pair', 0)
  expect(mobile.status()).toEqual({ state: 'pairing', revision: 1 })
  await mobile.act('cancel', 0)
  expect(mobile.status().state).toBe('pairing')
  const menu = mobile.item().submenu
  if (!Array.isArray(menu)) throw new Error('Expected mobile submenu')
  const cancel = menu.find(item => item.label === 'Cancel connection')!
  expect(cancel.click).toBeDefined()
  Reflect.apply(cancel.click!, cancel, [])
  expect(mobile.status()).toEqual({ state: 'off', revision: 1 })
  vault.resolve(true)
  expect(changed).toHaveBeenCalledTimes(2)

  // A saved phone remains revocable when the connection drops during consent.
  h.deps.db.exec("INSERT INTO mobile_grant(id, sealed) VALUES (1, X'01')")
  const restore = deferred<never>()
  decrypt.mockReturnValue(restore.promise)
  const saved = mobileMenu(deps, changed)!
  saved.stop()
  const offline = saved.status()
  expect(offline.state).toBe('offline')
  await saved.act('reconnect', offline.revision)
  expect(saved.status().state).toBe('restoring')
  await saved.act('cancel', saved.status().revision)
  expect(saved.status().state).toBe('offline')
  await saved.act('revoke', offline.revision)
  expect(saved.status().state).toBe('offline')
  const revoke = deferred<{ response: number }>()
  show.mockReturnValueOnce(revoke.promise)
  const confirmed = saved.act('revoke', saved.status().revision)
  saved.stop()
  revoke.resolve({ response: 0 })
  await confirmed
  expect(saved.status().state).toBe('off')
  restore.reject(new Error('Cancelled'))
})

it('requires explicit native confirmation before adding controls to a paired Home phone', async () => {
  const h = await pilot()
  onTestFinished(h.dispose)
  const bin = join(h.root, 'resources', 'bin')
  mkdirSync(bin, { recursive: true })
  for (const file of ['orbit-mobile', 'orbit-pairing']) writeFileSync(join(bin, file), '')
  show.mockReset()
  const launch = vi.spyOn(MobileHost.prototype, 'start').mockImplementation(function (this: MobileHost) {
    this.target = 'home'
  })
  const state = vi.spyOn(MobileHost.prototype, 'state', 'get').mockReturnValue('paired')
  const set = vi.spyOn(MobileHost.prototype, 'setControls').mockResolvedValue()
  try {
    const menu = mobileMenu({ ...h.deps, claude: { currentRequest: () => undefined } }, vi.fn())!
    await menu.act('enableControls', 1)
    expect(show).not.toHaveBeenCalled()
    show.mockResolvedValueOnce({ response: 1 })
    await menu.act('enableControls', 0)
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ buttons: ['Allow controls', 'Cancel'], defaultId: 1, cancelId: 1 }))
    expect(set).not.toHaveBeenCalled()
    show.mockResolvedValueOnce({ response: 0 })
    await menu.act('enableControls', 0)
    expect(set).toHaveBeenCalledWith(true)
    await menu.act('disableControls', 0)
    expect(set).toHaveBeenLastCalledWith(false)
    expect(show).toHaveBeenCalledTimes(2)
    const earlier = vi.spyOn(MobileHost.prototype, 'interactive', 'get').mockReturnValue(true)
    try {
      expect(menu.status()).toMatchObject({ interactive: true, workEnabled: false })
      show.mockResolvedValueOnce({ response: 1 })
      await menu.act('enableControls', 0)
      expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ detail: expect.stringContaining('start agents') }))
      expect(set).toHaveBeenCalledTimes(2)
    } finally { earlier.mockRestore() }
  } finally {
    set.mockRestore()
    state.mockRestore()
    launch.mockRestore()
  }
})

it('shows a pending retry as reconnecting, lets Reconnect try now and stops listening for wakes on quit', async () => {
  const h = await pilot()
  onTestFinished(h.dispose)
  const bin = join(h.root, 'resources', 'bin')
  mkdirSync(bin, { recursive: true })
  for (const file of ['orbit-mobile', 'orbit-pairing']) writeFileSync(join(bin, file), '')
  // A retry only ever follows a saved pairing.
  h.deps.db.exec("INSERT INTO mobile_grant(id, sealed) VALUES (1, X'01')")
  const start = vi.spyOn(MobileHost.prototype, 'start').mockImplementation(() => {})
  const wake = vi.spyOn(MobileHost.prototype, 'wake').mockImplementation(() => {})
  const stop = vi.spyOn(MobileHost.prototype, 'stop').mockImplementation(() => {})
  const state = vi.spyOn(MobileHost.prototype, 'state', 'get').mockReturnValue('connecting')
  const retrying = vi.spyOn(MobileHost.prototype, 'retrying', 'get').mockReturnValue(true)
  onTestFinished(() => { for (const spy of [start, wake, stop, state, retrying]) spy.mockRestore() })
  power.on.mockClear()
  const menu = mobileMenu({ ...h.deps, claude: { currentRequest: () => undefined } }, vi.fn())!
  expect(start).toHaveBeenCalledTimes(1)
  expect(menu.status()).toEqual({ state: 'restoring', revision: 0, retrying: true })
  const items = menu.item().submenu
  if (!Array.isArray(items)) throw new Error('Expected mobile submenu')
  expect(items.map(item => item.label)).toEqual(['Connecting…', 'Reconnect', 'Cancel connection'])
  await menu.act('reconnect', 0)
  expect(start).toHaveBeenCalledTimes(2)
  const [[event, listener]] = power.on.mock.calls
  expect(event).toBe('resume')
  listener()
  expect(wake).toHaveBeenCalledTimes(1)
  menu.stop()
  expect(power.off).toHaveBeenCalledWith('resume', listener)
  expect(stop).toHaveBeenCalledTimes(1)
})
