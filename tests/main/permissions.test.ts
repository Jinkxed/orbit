// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { allowPermission, guardPermissions } from '../../src/main/permissions'
import { ORBIT_PAGE } from './orbitEvent'

const mic = { permission: 'media', url: ORBIT_PAGE, isMainFrame: true, mediaTypes: ['audio'] }

describe('allowPermission', () => {
  it('grants Orbit’s page the mic and the clipboard', () => {
    expect(allowPermission(mic)).toBe(true)
    expect(allowPermission({ ...mic, url: `${ORBIT_PAGE}#board` })).toBe(true)
    expect(allowPermission({ permission: 'clipboard-sanitized-write', url: ORBIT_PAGE, isMainFrame: true })).toBe(true)
    expect(allowPermission({ permission: 'clipboard-read', url: ORBIT_PAGE, isMainFrame: true })).toBe(true)
    expect(allowPermission({ permission: 'clipboard-read', url: 'https://example.com/', isMainFrame: true })).toBe(false)
  })

  it('denies another origin, a subframe and a frame with no URL', () => {
    expect(allowPermission({ ...mic, url: 'https://example.com/' })).toBe(false)
    expect(allowPermission({ ...mic, url: 'file:///tmp/index.html' })).toBe(false)
    expect(allowPermission({ ...mic, isMainFrame: false })).toBe(false)
    expect(allowPermission({ ...mic, url: undefined })).toBe(false)
  })

  it('denies the camera, and media naming no kind', () => {
    expect(allowPermission({ ...mic, mediaTypes: ['video'] })).toBe(false)
    expect(allowPermission({ ...mic, mediaTypes: ['audio', 'video'] })).toBe(false)
    expect(allowPermission({ ...mic, mediaTypes: ['unknown'] })).toBe(false)
    expect(allowPermission({ ...mic, mediaTypes: [] })).toBe(false)
    const { mediaTypes: _, ...noKind } = mic
    expect(allowPermission(noKind)).toBe(false)
  })

  it('denies every other permission, even to Orbit’s page', () => {
    const others = [
      'deprecated-sync-clipboard-read', 'display-capture', 'fileSystem', 'fullscreen', 'geolocation',
      'hid', 'idle-detection', 'local-fonts', 'mediaKeySystem', 'midi', 'midiSysex', 'notifications', 'openExternal',
      'pointerLock', 'serial', 'storage-access', 'usb', 'window-management', 'unknown',
    ]
    for (const permission of others) expect(allowPermission({ permission, url: ORBIT_PAGE, isMainFrame: true })).toBe(false)
  })
})

describe('guardPermissions', () => {
  it('decides requests and checks by allowPermission', () => {
    let request!: (wc: unknown, permission: string, cb: (ok: boolean) => void, details: object) => void
    let check!: (wc: unknown, permission: string, origin: string, details: object) => boolean
    guardPermissions({
      setPermissionRequestHandler: (h: never) => (request = h),
      setPermissionCheckHandler: (h: never) => (check = h),
    } as never)
    const cb = vi.fn()
    request(null, 'media', cb, { requestingUrl: ORBIT_PAGE, isMainFrame: true, mediaTypes: ['audio'] })
    request(null, 'media', cb, { requestingUrl: ORBIT_PAGE, isMainFrame: true, mediaTypes: ['video'] })
    request(null, 'geolocation', cb, { requestingUrl: ORBIT_PAGE, isMainFrame: true })
    expect(cb.mock.calls).toEqual([[true], [false], [false]])
    expect(check(null, 'media', 'file://', { requestingUrl: ORBIT_PAGE, isMainFrame: true, mediaType: 'audio' })).toBe(true)
    expect(check(null, 'media', 'file://', { requestingUrl: ORBIT_PAGE, isMainFrame: false, mediaType: 'audio' })).toBe(false)
    expect(check(null, 'notifications', 'file://', { requestingUrl: ORBIT_PAGE, isMainFrame: true })).toBe(false)
  })
})
