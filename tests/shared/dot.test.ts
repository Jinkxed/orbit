import { describe, expect, it } from 'vitest'
import { DOT_ENABLED_KEY, DOT_UPDATES_KEY, dotUpdatesOn, dotWanted } from '../../src/shared/dot'

describe('the dot settings', () => {
  it('are stored under their own keys', () => {
    expect(DOT_ENABLED_KEY).toBe('dot.enabled')
    expect(DOT_UPDATES_KEY).toBe('dot.updates')
  })

  it('want the dot when unset or on with Codex signed in', () => {
    expect(dotWanted(null, true)).toBe(true)
    expect(dotWanted('on', true)).toBe(true)
  })

  it('never want it when turned off, or without Codex', () => {
    expect(dotWanted('off', true)).toBe(false)
    expect(dotWanted('off', false)).toBe(false)
    expect(dotWanted(null, false)).toBe(false)
    expect(dotWanted('on', false)).toBe(false)
  })

  it('keep updates to the dot on unless turned off', () => {
    expect(dotUpdatesOn(null)).toBe(true)
    expect(dotUpdatesOn('on')).toBe(true)
    expect(dotUpdatesOn('off')).toBe(false)
  })
})
