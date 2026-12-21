import { expect, it } from 'vitest'
import { DEFAULT_LIMITS, delegationRoles, parseDelegation } from '../../src/shared/delegation'

it('keeps automatic delegation opt-in with cross-provider execution available by default', () => {
  const settings = parseDelegation(null)
  expect(settings).toMatchObject({ strategy: 'off', crossProvider: true })
  for (const lead of ['claude-opus-5-5', 'gpt-6.2-astra', 'gpt-6.3-astra']) {
    expect(delegationRoles(settings, lead)).toEqual(['lead', 'execute', 'review'])
  }
  for (const id of ['claude-sonnet-5-5', 'gpt-6.2-sol']) expect(delegationRoles(settings, id)).toEqual(['execute'])
  for (const id of ['gpt-6.1-terra', 'claude-haiku-5-5', 'claude-fable-5-2', 'future-model', 'constructor']) {
    expect(delegationRoles(settings, id)).toEqual([])
  }
})

it('never expands an explicit allowlist on discovery, empty settings or corrupt input', () => {
  const saved = { strategy: 'balanced', crossProvider: false, roles: { custom: ['execute', 'invalid'], other: [] } }
  expect(parseDelegation(JSON.stringify(saved))).toEqual({ ...saved, roles: { custom: ['execute'], other: [] }, limits: DEFAULT_LIMITS })
  for (const raw of ['broken', '{}', '{"strategy":"economy"}', 'null']) {
    expect(parseDelegation(raw)).toEqual({ strategy: 'off', crossProvider: false, roles: {}, limits: DEFAULT_LIMITS })
  }
})

it('lets ten workers per request, five at once and three follow-ups each by default, and keeps saved limits in range', () => {
  expect(DEFAULT_LIMITS).toEqual({ total: 10, concurrent: 5, followUps: 3 })
  expect(parseDelegation(null).limits).toEqual(DEFAULT_LIMITS)
  const saved = (limits: unknown) => parseDelegation(JSON.stringify({ strategy: 'balanced', crossProvider: true, roles: {}, limits })).limits
  expect(saved({ total: 4, concurrent: 2, followUps: 0 })).toEqual({ total: 4, concurrent: 2, followUps: 0 })
  // Each limit out of range, not a whole number, or missing takes its default; the others keep what was saved.
  expect(saved({ total: 0, concurrent: 9, followUps: 1.5 })).toEqual(DEFAULT_LIMITS)
  expect(saved({ total: '7', concurrent: 3 })).toEqual({ ...DEFAULT_LIMITS, concurrent: 3 })
  expect(saved('wide')).toEqual(DEFAULT_LIMITS)
})
