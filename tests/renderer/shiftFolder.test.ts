import { describe, expect, it, vi } from 'vitest'
import { defaultShiftFolder } from '../../src/renderer/shifts/useShifts'
import type { OrbitBridge } from '../../src/shared/types'

const bridge = (home: string | null, recent: string[]): Pick<OrbitBridge, 'sessions' | 'settings'> =>
  ({
    sessions: { folders: vi.fn(async () => recent) },
    settings: { get: vi.fn(async (key: string) => (key === 'composer.folder' ? home : null)), set: vi.fn(async () => {}) },
  }) as unknown as Pick<OrbitBridge, 'sessions' | 'settings'>

describe('defaultShiftFolder', () => {
  it('is Home’s remembered folder while it is a recent one', async () => {
    expect(await defaultShiftFolder(bridge('/Users/me/billing', ['/Users/me/vale', '/Users/me/billing']))).toBe('/Users/me/billing')
  })

  it.each([
    ['gone from the recent folders', '/Users/me/old'],
    ['Scratch', 'scratch'],
    ['never picked', null],
  ])('is the newest recent folder when Home’s is %s', async (_, home) => {
    expect(await defaultShiftFolder(bridge(home, ['/Users/me/vale', '/Users/me/billing']))).toBe('/Users/me/vale')
  })

  it('is none before any folder was worked in', async () => {
    expect(await defaultShiftFolder(bridge('scratch', []))).toBeNull()
  })
})
