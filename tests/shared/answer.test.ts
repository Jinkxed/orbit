import { describe, expect, it } from 'vitest'
import { isValidAnswer } from '../../src/shared/answer'

describe('isValidAnswer', () => {
  it('accepts the three decisions and string answers', () => {
    for (const decision of ['accept', 'acceptForSession', 'decline']) expect(isValidAnswer({ kind: 'approval', decision })).toBe(true)
    expect(isValidAnswer({ kind: 'question', answers: { q: 'a' } })).toBe(true)
    expect(isValidAnswer({ kind: 'approval', decision: 'accept', version: 'fp-1' })).toBe(true)
  })
  it('rejects unknown decisions and malformed answers', () => {
    expect(isValidAnswer({ kind: 'approval', decision: 'allow' })).toBe(false)
    expect(isValidAnswer({ kind: 'approval' })).toBe(false)
    expect(isValidAnswer({ kind: 'approval', decision: 'accept', version: 7 })).toBe(false)
    expect(isValidAnswer({ kind: 'question', answers: { q: 1 } })).toBe(false)
    expect(isValidAnswer({ kind: 'question' })).toBe(false)
    expect(isValidAnswer(null)).toBe(false)
  })
})
