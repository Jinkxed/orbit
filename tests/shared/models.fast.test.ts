import { describe, expect, it } from 'vitest'
import { fastUnavailable, supportsFast, versionAtLeast } from '../../src/shared/models'

describe('fast mode by Claude Code version', () => {
  it('compares dotted versions part by part', () => {
    expect(versionAtLeast('2.1.321', '2.1.321')).toBe(true)
    expect(versionAtLeast('2.1.322', '2.1.321')).toBe(true)
    expect(versionAtLeast('2.2.0', '2.1.321')).toBe(true)
    expect(versionAtLeast('2.1.319', '2.1.321')).toBe(false)
    expect(versionAtLeast('2.1.3', '2.1.21')).toBe(false)
    expect(versionAtLeast('10.0.0', '9.9.9')).toBe(true)
  })

  it('Fable 5.2 offers fast mode from Claude Code 2.1.321; Opus 5.5 with any', () => {
    expect(supportsFast('claude-fable-5-2')).toBe(true)
    expect(fastUnavailable('claude-fable-5-2', '2.1.319')).toBe('2.1.321')
    expect(fastUnavailable('claude-fable-5-2', '2.1.321')).toBeNull()
    expect(fastUnavailable('claude-opus-5-5', '2.1.0')).toBeNull()
    expect(fastUnavailable('gpt-6.2-sol', '2.1.0')).toBeNull()
  })

  it('an unknown version does not grey it out: a run that asks hears from the CLI', () => {
    expect(fastUnavailable('claude-fable-5-2', null)).toBeNull()
  })
})
