import { describe, expect, it } from 'vitest'
import { isValidAnswer } from '../../src/shared/answer'

describe('isValidAnswer', () => {
  it('accepts approval decisions and string answers', () => {
    expect(isValidAnswer({ kind: 'approval', decision: 'acceptAlways', generation: 'live' })).toBe(true)
    for (const decision of ['accept', 'acceptForSession', 'decline']) expect(isValidAnswer({ kind: 'approval', decision })).toBe(true)
    expect(isValidAnswer({ kind: 'question', answers: { q: 'a' } })).toBe(true)
  })
  it('rejects unknown decisions and malformed answers', () => {
    expect(isValidAnswer({ kind: 'approval', decision: 'acceptAlways' })).toBe(false)
    expect(isValidAnswer({ kind: 'approval', decision: 'acceptAlways', generation: '' })).toBe(false)
    expect(isValidAnswer({ kind: 'approval', decision: 'allow' })).toBe(false)
    expect(isValidAnswer({ kind: 'approval' })).toBe(false)
    expect(isValidAnswer({ kind: 'question', answers: { q: 1 } })).toBe(false)
    expect(isValidAnswer({ kind: 'question' })).toBe(false)
    expect(isValidAnswer(null)).toBe(false)
  })
})
